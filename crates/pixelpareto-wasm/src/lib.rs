//! WebAssembly entry points for the PixelPareto web worker.
//!
//! A deliberately small C ABI instead of wasm-bindgen: the worker needs one
//! call ("convert these bytes with these settings"), so raw exports avoid a
//! JS glue generator and its version coupling. Contract (also in
//! web/src/worker/wasm.ts):
//!
//! 1. `pp_alloc(len)` → pointer; JS copies the file into wasm memory.
//! 2. `pp_convert(input, input_len, settings, settings_len)` takes ownership
//!    of the input buffer (freed right after decoding) and borrows the
//!    settings JSON (JS frees it with `pp_free`). Returns 0 on success, 1 on
//!    a conversion error.
//! 3. `pp_result_*` expose the JPEG bytes and a JSON document: the report on
//!    success, `{"code","message"}` on error. `pp_result_clear()` frees them.
//!
//! Comparison view (one image per instance, `pixelpareto_core::preview`):
//! `pp_preview_open(input, input_len, color)` takes ownership of the input
//! like `pp_convert` and prepares it for the color handling (0 = preserve,
//! 1 = convert to sRGB); the result JSON is the preview info.
//! `pp_preview_encode(settings, settings_len)` encodes with those settings;
//! the result JSON is the report (measured only in target mode), the bytes
//! slot holds the JPEG. `pp_preview_measure(jpeg, jpeg_len)` borrows a JPEG
//! made from the open image (JS frees it) and measures it (result JSON
//! `{psnr, ssimulacra2}`); the web app does this in a second instance, so
//! the slow measurement never blocks rendering. `pp_preview_keep()` sets the
//! last encode's decode aside (render layer 3), so the next encode can be
//! shown next to it (the blind A/B comparison). `pp_preview_render(layer, x,
//! y, w, h, out_w, out_h, gain)` puts RGBA display pixels into the bytes slot
//! (`pp_result_jpeg_*`); layers 0 source, 1 JPEG, 2 difference, 3 kept.
//! `pp_preview_close()` frees the image. All return 0 / 1 like `pp_convert`.
//!
//! Imports (module "env"): `pp_now() -> f64` (ms), `pp_progress(stage, fraction)`,
//! `pp_panic(ptr, len)` (called with the panic message before the trap).
//!
//! The instance is single-threaded; one instance per Web Worker.

#![allow(unsafe_code)] // Raw-pointer FFI is the purpose of this crate.

use std::sync::Mutex;

use pixelpareto_core::pipeline::{Hooks, Stage, convert_owned};
use pixelpareto_core::settings::Settings;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn pp_now() -> f64;
    fn pp_progress(stage: u32, fraction: f32);
    fn pp_panic(ptr: *const u8, len: usize);
}

struct JsHooks;

impl Hooks for JsHooks {
    fn now_ms(&self) -> f64 {
        #[cfg(target_arch = "wasm32")]
        // SAFETY: imported function without preconditions.
        return unsafe { pp_now() };
        #[cfg(not(target_arch = "wasm32"))]
        0.0
    }
    fn progress(&mut self, stage: Stage, fraction: f32) {
        #[cfg(target_arch = "wasm32")]
        // SAFETY: imported function without preconditions.
        unsafe {
            pp_progress(stage.index(), fraction)
        };
        #[cfg(not(target_arch = "wasm32"))]
        let _ = (stage, fraction);
    }
}

struct Output {
    jpeg: Vec<u8>,
    json: Vec<u8>,
}

static OUTPUT: Mutex<Option<Output>> = Mutex::new(None);

fn install_panic_hook() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            let msg = info.to_string();
            #[cfg(target_arch = "wasm32")]
            // SAFETY: pointer/length describe a live string for the call.
            unsafe {
                pp_panic(msg.as_ptr(), msg.len())
            };
            #[cfg(not(target_arch = "wasm32"))]
            eprintln!("{msg}");
        }));
    });
}

/// Allocate `len` bytes for JS to fill. Returns null on allocation failure
/// or when `len` exceeds the input size limit (callers should check the file
/// size first and report "too large").
#[unsafe(no_mangle)]
pub extern "C" fn pp_alloc(len: usize) -> *mut u8 {
    install_panic_hook();
    if len > pixelpareto_core::decode::MAX_FILE_BYTES {
        return std::ptr::null_mut();
    }
    let mut v: Vec<u8> = Vec::new();
    if v.try_reserve_exact(len).is_err() {
        return std::ptr::null_mut();
    }
    v.resize(len, 0);
    Box::into_raw(v.into_boxed_slice()).cast::<u8>()
}

/// Free a buffer from `pp_alloc` that was not handed to `pp_convert`.
///
/// # Safety
/// `ptr`/`len` must come from `pp_alloc` and not have been freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pp_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        // SAFETY: per contract, this is a leaked Box<[u8]> of exactly `len` bytes.
        drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
    }
}

/// Convert one image. See the module docs for ownership.
///
/// # Safety
/// `input` must come from `pp_alloc(input_len)`; `settings` must point to
/// `settings_len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pp_convert(
    input: *mut u8,
    input_len: usize,
    settings: *const u8,
    settings_len: usize,
) -> u32 {
    install_panic_hook();
    pp_result_clear();
    // SAFETY: per contract.
    let input: Vec<u8> =
        unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(input, input_len)) }.into_vec();
    // SAFETY: per contract.
    let settings = unsafe { parse_settings(settings, settings_len) };
    let result = settings.and_then(|s| convert_owned(input, &s, &mut JsHooks));
    set_result(result.map(|c| (c.jpeg, to_json(&c.report))))
}

/// # Safety
/// `ptr` must point to `len` readable bytes.
unsafe fn parse_settings(ptr: *const u8, len: usize) -> pixelpareto_core::Result<Settings> {
    // SAFETY: per contract.
    let json = unsafe { std::slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(json)
        .map_err(|_| pixelpareto_core::Error::InvalidSettings("settings are not UTF-8".into()))
        .and_then(Settings::from_json)
}

static PREVIEW: Mutex<Option<pixelpareto_core::preview::Preview>> = Mutex::new(None);

fn set_result(result: pixelpareto_core::Result<(Vec<u8>, Vec<u8>)>) -> u32 {
    let (status, output) = match result {
        Ok((bytes, json)) => (0, Output { jpeg: bytes, json }),
        Err(e) => (
            1,
            Output {
                jpeg: Vec::new(),
                json: serde_json::to_vec(
                    &serde_json::json!({ "code": e.code(), "message": e.to_string() }),
                )
                .unwrap_or_default(),
            },
        ),
    };
    *OUTPUT.lock().unwrap_or_else(|p| p.into_inner()) = Some(output);
    status
}

fn to_json(v: &impl serde::Serialize) -> Vec<u8> {
    serde_json::to_vec(v).unwrap_or_else(|_| b"{}".to_vec())
}

/// Open an image for the comparison view. See the module docs.
///
/// # Safety
/// `input` must come from `pp_alloc(input_len)`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pp_preview_open(input: *mut u8, input_len: usize, color: u32) -> u32 {
    use pixelpareto_core::settings::ColorHandling;
    install_panic_hook();
    pp_result_clear();
    // Release the previous image before decoding the next one.
    *PREVIEW.lock().unwrap_or_else(|p| p.into_inner()) = None;
    // SAFETY: per contract.
    let input: Vec<u8> =
        unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(input, input_len)) }.into_vec();
    let handling = if color == 1 {
        ColorHandling::ConvertToSrgb
    } else {
        ColorHandling::Preserve
    };
    let result = pixelpareto_core::preview::Preview::open(input, handling, &mut JsHooks).map(|p| {
        let json = to_json(&p.info());
        *PREVIEW.lock().unwrap_or_else(|p| p.into_inner()) = Some(p);
        (Vec::new(), json)
    });
    set_result(result)
}

fn no_preview() -> pixelpareto_core::Error {
    pixelpareto_core::Error::InvalidSettings("no image is open for comparison".into())
}

/// Encode the open image. See the module docs.
///
/// # Safety
/// `settings` must point to `settings_len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pp_preview_encode(settings: *const u8, settings_len: usize) -> u32 {
    install_panic_hook();
    pp_result_clear();
    // SAFETY: per contract.
    let settings = unsafe { parse_settings(settings, settings_len) };
    let mut guard = PREVIEW.lock().unwrap_or_else(|p| p.into_inner());
    let result = settings
        .and_then(|s| {
            let p = guard.as_mut().ok_or_else(no_preview)?;
            p.encode(&s, &mut JsHooks)
        })
        .map(|(report, jpeg)| (jpeg, to_json(&report)));
    drop(guard);
    set_result(result)
}

/// Measure a JPEG of the open image. See the module docs.
///
/// # Safety
/// `jpeg` must point to `jpeg_len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pp_preview_measure(jpeg: *const u8, jpeg_len: usize) -> u32 {
    install_panic_hook();
    // No pp_result_clear() first: `jpeg` may point into the previous result
    // (the encode's bytes slot); set_result replaces it after measuring.
    // SAFETY: per contract.
    let jpeg = unsafe { std::slice::from_raw_parts(jpeg, jpeg_len) };
    let guard = PREVIEW.lock().unwrap_or_else(|p| p.into_inner());
    let result = guard
        .as_ref()
        .ok_or_else(no_preview)
        .and_then(|p| p.measure(jpeg))
        .map(|m| (Vec::new(), to_json(&m)));
    drop(guard);
    set_result(result)
}

/// Set the last encode's decode aside as the kept layer. See the module docs.
#[unsafe(no_mangle)]
pub extern "C" fn pp_preview_keep() -> u32 {
    install_panic_hook();
    pp_result_clear();
    let mut guard = PREVIEW.lock().unwrap_or_else(|p| p.into_inner());
    let result = guard
        .as_mut()
        .ok_or_else(no_preview)
        .and_then(|p| p.keep())
        .map(|()| (Vec::new(), b"{}".to_vec()));
    drop(guard);
    set_result(result)
}

/// Render display pixels of the open image. See the module docs.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)] // A flat C ABI.
pub extern "C" fn pp_preview_render(
    layer: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    out_w: u32,
    out_h: u32,
    gain: f32,
) -> u32 {
    use pixelpareto_core::preview::{Layer, Rect};
    install_panic_hook();
    pp_result_clear();
    let guard = PREVIEW.lock().unwrap_or_else(|p| p.into_inner());
    let result = guard
        .as_ref()
        .ok_or_else(no_preview)
        .and_then(|p| {
            let layer = Layer::from_index(layer).ok_or_else(|| {
                pixelpareto_core::Error::InvalidSettings("unknown render layer".into())
            })?;
            p.render(layer, Rect { x, y, w, h }, out_w, out_h, gain)
        })
        .map(|pixels| (pixels, b"{}".to_vec()));
    drop(guard);
    set_result(result)
}

/// Free the comparison image and any result.
#[unsafe(no_mangle)]
pub extern "C" fn pp_preview_close() {
    pp_result_clear();
    *PREVIEW.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

fn with_output<T>(f: impl FnOnce(&Output) -> T, default: T) -> T {
    OUTPUT
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map_or(default, f)
}

#[unsafe(no_mangle)]
pub extern "C" fn pp_result_jpeg_ptr() -> *const u8 {
    with_output(|o| o.jpeg.as_ptr(), std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn pp_result_jpeg_len() -> usize {
    with_output(|o| o.jpeg.len(), 0)
}

#[unsafe(no_mangle)]
pub extern "C" fn pp_result_json_ptr() -> *const u8 {
    with_output(|o| o.json.as_ptr(), std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn pp_result_json_len() -> usize {
    with_output(|o| o.json.len(), 0)
}

/// Free the last result.
#[unsafe(no_mangle)]
pub extern "C" fn pp_result_clear() {
    *OUTPUT.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

/// Build information as JSON into the result slot (`pp_result_json_*`).
#[unsafe(no_mangle)]
pub extern "C" fn pp_info() {
    let json = serde_json::to_vec(&serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "encoder": "zenjpeg 0.9",
        "simd128": cfg!(target_feature = "simd128"),
        "relaxedSimd": cfg!(target_feature = "relaxed-simd"),
    }))
    .unwrap_or_default();
    *OUTPUT.lock().unwrap_or_else(|p| p.into_inner()) = Some(Output {
        jpeg: Vec::new(),
        json,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The result slot is global: tests that use it must not interleave.
    static SERIAL: Mutex<()> = Mutex::new(());

    fn serial() -> std::sync::MutexGuard<'static, ()> {
        SERIAL.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn run(input: &[u8], settings: &str) -> (u32, Vec<u8>, serde_json::Value) {
        let p = pp_alloc(input.len());
        // SAFETY: p has input.len() bytes.
        unsafe { std::ptr::copy_nonoverlapping(input.as_ptr(), p, input.len()) };
        // SAFETY: per contract.
        let status = unsafe { pp_convert(p, input.len(), settings.as_ptr(), settings.len()) };
        let jpeg = with_output(|o| o.jpeg.clone(), Vec::new());
        let json = with_output(
            |o| serde_json::from_slice(&o.json).unwrap(),
            serde_json::Value::Null,
        );
        pp_result_clear();
        (status, jpeg, json)
    }

    #[test]
    fn abi_round_trip_success_and_error() {
        let _serial = serial();
        let img = pixelpareto_core::synth::photo_like(40, 30, 1);
        let tiff = pixelpareto_core::synth::encode_tiff(&img, &Default::default()).unwrap();
        let (status, jpeg, json) = run(&tiff, r#"{"quality": 85}"#);
        assert_eq!(status, 0, "{json}");
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8]);
        assert_eq!(json["output"]["width"], 40);
        assert_eq!(json["output"]["bytes"], jpeg.len());

        let (status, jpeg, json) = run(b"garbage", "{}");
        assert_eq!(status, 1);
        assert!(jpeg.is_empty());
        assert_eq!(json["code"], "unsupported-format");

        let (status, _, json) = run(&tiff, r#"{"quality": "high"}"#);
        assert_eq!(status, 1);
        assert_eq!(json["code"], "invalid-settings");
    }

    fn result() -> (Vec<u8>, serde_json::Value) {
        let bytes = with_output(|o| o.jpeg.clone(), Vec::new());
        let json = with_output(
            |o| serde_json::from_slice(&o.json).unwrap(),
            serde_json::Value::Null,
        );
        (bytes, json)
    }

    #[test]
    fn preview_abi_open_encode_measure_render_close() {
        // Smoke test of the C ABI; behaviour is tested in core's preview.rs.
        let _serial = serial();
        let img = pixelpareto_core::synth::photo_like(40, 30, 1);
        let tiff = pixelpareto_core::synth::encode_tiff(&img, &Default::default()).unwrap();
        let p = pp_alloc(tiff.len());
        // SAFETY: p has tiff.len() bytes.
        unsafe { std::ptr::copy_nonoverlapping(tiff.as_ptr(), p, tiff.len()) };
        // SAFETY: per contract.
        assert_eq!(unsafe { pp_preview_open(p, tiff.len(), 0) }, 0);
        assert_eq!(result().1["width"], 40);

        let s = r#"{"quality": 70, "color": "preserve"}"#;
        // SAFETY: per contract.
        assert_eq!(unsafe { pp_preview_encode(s.as_ptr(), s.len()) }, 0);
        let (jpeg, report) = result();
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8]);
        assert_eq!(report["output"]["bytes"], jpeg.len());
        // The JPEG may be measured straight from the result slot.
        // SAFETY: the slot holds the encode's JPEG until the call replaces it.
        assert_eq!(
            unsafe { pp_preview_measure(pp_result_jpeg_ptr(), pp_result_jpeg_len()) },
            0
        );
        assert!(result().1["ssimulacra2"].as_f64().is_some());
        for layer in 0..3 {
            assert_eq!(pp_preview_render(layer, 0, 0, 40, 30, 20, 15, 4.0), 0);
            assert_eq!(result().0.len(), 20 * 15 * 4);
        }
        // Nothing kept yet; keep, then both encodes can be rendered.
        assert_eq!(pp_preview_render(3, 0, 0, 40, 30, 20, 15, 1.0), 1);
        assert_eq!(result().1["code"], "invalid-settings");
        assert_eq!(pp_preview_render(1, 0, 0, 40, 30, 40, 30, 1.0), 0);
        let first = result().0;
        assert_eq!(pp_preview_keep(), 0);
        assert_eq!(pp_preview_render(3, 0, 0, 40, 30, 40, 30, 1.0), 0);
        assert_eq!(result().0, first);
        // Moved: the JPEG layer is empty, and there is nothing left to keep.
        assert_eq!(pp_preview_render(1, 0, 0, 40, 30, 40, 30, 1.0), 1);
        assert_eq!(pp_preview_keep(), 1);
        assert_eq!(result().1["code"], "invalid-settings");
        let s95 = r#"{"quality": 95, "color": "preserve"}"#;
        // SAFETY: per contract.
        assert_eq!(unsafe { pp_preview_encode(s95.as_ptr(), s95.len()) }, 0);
        assert_eq!(pp_preview_render(1, 0, 0, 40, 30, 40, 30, 1.0), 0);
        assert_ne!(result().0, first);
        assert_eq!(pp_preview_render(3, 0, 0, 40, 30, 40, 30, 1.0), 0);
        assert_eq!(result().0, first);
        assert_eq!(pp_preview_render(4, 0, 0, 40, 30, 20, 15, 1.0), 1);
        assert_eq!(result().1["code"], "invalid-settings");

        pp_preview_close();
        assert_eq!(pp_preview_keep(), 1);
        // SAFETY: jpeg is a live slice.
        assert_eq!(unsafe { pp_preview_measure(jpeg.as_ptr(), jpeg.len()) }, 1);
        pp_result_clear();
    }

    #[test]
    fn oversized_allocations_are_refused() {
        assert!(pp_alloc(pixelpareto_core::decode::MAX_FILE_BYTES + 1).is_null());
    }

    #[test]
    fn alloc_and_free() {
        let p = pp_alloc(1024);
        assert!(!p.is_null());
        // SAFETY: fresh allocation.
        unsafe { pp_free(p, 1024) };
    }
}
