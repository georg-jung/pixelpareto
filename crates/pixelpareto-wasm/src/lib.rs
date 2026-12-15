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
    let settings_json = unsafe { std::slice::from_raw_parts(settings, settings_len) };

    let result = std::str::from_utf8(settings_json)
        .map_err(|_| pixelpareto_core::Error::InvalidSettings("settings are not UTF-8".into()))
        .and_then(Settings::from_json)
        .and_then(|s| convert_owned(input, &s, &mut JsHooks));

    let (status, output) = match result {
        Ok(c) => {
            let json = serde_json::to_vec(&c.report).unwrap_or_else(|_| b"{}".to_vec());
            (0, Output { jpeg: c.jpeg, json })
        }
        Err(e) => {
            let json = serde_json::to_vec(
                &serde_json::json!({ "code": e.code(), "message": e.to_string() }),
            )
            .unwrap_or_default();
            (
                1,
                Output {
                    jpeg: Vec::new(),
                    json,
                },
            )
        }
    };
    *OUTPUT.lock().unwrap_or_else(|p| p.into_inner()) = Some(output);
    status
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
