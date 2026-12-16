//! Input decoding and normalization.
//!
//! Produces [`DecodedImage`]: interleaved gray or RGB samples exactly as
//! stored in the file (8 or 16 bits, *code values* in whatever color space
//! the file is in — usually gamma-encoded sRGB). No color conversion, no bit
//! depth reduction and no orientation is applied here.
//!
//! Supported: baseline/extended TIFF (uncompressed, LZW, Deflate/"ZIP",
//! PackBits; horizontal predictor; chunky or planar; strips or tiles;
//! II or MM; BigTIFF) with 8- or 16-bit unsigned integer gray or RGB, with or
//! without alpha. PNG with 8/16-bit gray, RGB, palette, with or without
//! alpha. Everything else is rejected with an explanation.

use std::io::Cursor;

use crate::metadata::SourceMetadata;
use crate::{Error, Result};

mod strips;

/// Largest accepted image in pixels (≈ 120 MP: admits 100–102 MP medium
/// format). Keeps worst-case WASM memory per worker below ~2.5 GB.
pub const MAX_PIXELS: u64 = 120_000_000;
/// JPEG's field allows 65535, but libjpeg(-turbo) and zenjpeg's decoder
/// refuse more than 65500 per side; stay decodable everywhere.
pub const MAX_DIMENSION: u32 = 65_500;
/// Largest accepted input file (below wasm32's 2 GiB allocation bound).
pub const MAX_FILE_BYTES: usize = 2_000_000_000;
/// Cap for decompressed text chunks (PNG iTXt XMP): bounds decompression bombs.
pub const MAX_TEXT_BYTES: usize = 16 << 20;

/// Decoded samples, interleaved, `channels` per pixel.
#[derive(Debug, Clone, PartialEq)]
pub enum Samples {
    U8(Vec<u8>),
    U16(Vec<u16>),
}

impl Samples {
    pub fn len(&self) -> usize {
        match self {
            Samples::U8(v) => v.len(),
            Samples::U16(v) => v.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn bits(&self) -> u8 {
        match self {
            Samples::U8(_) => 8,
            Samples::U16(_) => 16,
        }
    }
}

/// An image as stored in the source file, minus alpha.
#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub width: u32,
    pub height: u32,
    /// 1 (gray) or 3 (RGB).
    pub channels: u8,
    pub samples: Samples,
    /// EXIF orientation (1–8) as stored; read from the image directory
    /// itself so it survives metadata that could not be parsed.
    pub orientation: u16,
    pub metadata: SourceMetadata,
    pub info: SourceInfo,
}

/// Human-readable facts about the source, for reports.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    /// "TIFF" or "PNG".
    pub format: String,
    /// Compression as named in the file, e.g. "Deflate", "LZW", "None".
    pub compression: String,
    pub bits_per_sample: u8,
    /// "RGB", "Gray", "RGBA", "Gray+Alpha".
    pub color_model: String,
    /// The source had a non-opaque alpha channel that was flattened onto white.
    pub alpha_flattened: bool,
    pub warnings: Vec<String>,
}

/// Detect the container and decode.
pub fn decode(bytes: &[u8]) -> Result<DecodedImage> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(Error::TooLarge(format!(
            "the file is {} MB; the limit is {} MB",
            bytes.len() >> 20,
            MAX_FILE_BYTES >> 20
        )));
    }
    match sniff(bytes) {
        Some(Format::Tiff) => decode_tiff(bytes),
        Some(Format::Png) => decode_png(bytes),
        None => Err(Error::UnsupportedFormat(
            "expected a TIFF or PNG file (a 16-bit TIFF export from your photo editor works best)"
                .into(),
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Tiff,
    Png,
}

/// Identify the file type from its signature.
pub fn sniff(bytes: &[u8]) -> Option<Format> {
    match bytes {
        [b'I', b'I', 42, 0, ..] | [b'M', b'M', 0, 42, ..] => Some(Format::Tiff),
        [b'I', b'I', 43, 0, ..] | [b'M', b'M', 0, 43, ..] => Some(Format::Tiff), // BigTIFF
        [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, ..] => Some(Format::Png),
        _ => None,
    }
}

fn check_dimensions(width: u32, height: u32) -> Result<()> {
    if width == 0 || height == 0 {
        return Err(Error::Malformed("image has zero width or height".into()));
    }
    if width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(Error::TooLarge(format!(
            "{width} × {height} pixels; JPEG allows at most {MAX_DIMENSION} pixels per side"
        )));
    }
    let pixels = u64::from(width) * u64::from(height);
    if pixels > MAX_PIXELS {
        return Err(Error::TooLarge(format!(
            "{:.0} megapixels; the limit is {} megapixels",
            pixels as f64 / 1e6,
            MAX_PIXELS / 1_000_000
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------- TIFF

fn tiff_err(e: tiff::TiffError) -> Error {
    use tiff::TiffError as E;
    match e {
        E::FormatError(f) => Error::Malformed(format!("TIFF structure: {f}")),
        E::UnsupportedError(u) => Error::UnsupportedTiff(format!(
            "{u}. Export from your editor as TIFF, 8 or 16 bits/component, RGB, compression None or ZIP."
        )),
        E::IoError(io) => Error::Malformed(format!("unexpected end of file ({io})")),
        E::LimitsExceeded => Error::TooLarge("TIFF exceeds decoder limits".into()),
        E::IntSizeError => Error::TooLarge("TIFF exceeds platform size limits".into()),
        E::UsageError(u) => Error::Malformed(format!("TIFF: {u}")),
    }
}

fn compression_name(code: u16) -> String {
    match code {
        1 => "None".into(),
        5 => "LZW".into(),
        8 | 32946 => "Deflate (ZIP)".into(),
        32773 => "PackBits".into(),
        6 | 7 => "JPEG".into(),
        34925 => "LZMA".into(),
        50000 => "Zstandard".into(),
        other => format!("compression #{other}"),
    }
}

fn decode_tiff(bytes: &[u8]) -> Result<DecodedImage> {
    use tiff::tags::Tag;

    // Metadata first: it is cheap and gives the best error for non-TIFFs.
    let (metadata, mut warnings) = match SourceMetadata::from_tiff(bytes) {
        Ok(m) => (m, Vec::new()),
        Err(e) => (
            SourceMetadata::default(),
            vec![format!("metadata could not be read and was skipped: {e}")],
        ),
    };

    // Reject absurd dimensions from the directory itself, before the TIFF
    // decoder validates strip sizes or allocates anything.
    if let Some(order) = metadata.byte_order {
        let dim = |tag| metadata.ifd0.get(tag).and_then(|e| e.first_uint(order));
        if let (Some(w), Some(h)) = (dim(256), dim(257)) {
            check_dimensions(
                u32::try_from(w).unwrap_or(u32::MAX),
                u32::try_from(h).unwrap_or(u32::MAX),
            )?;
        }
    }

    let mut limits = tiff::decoder::Limits::default();
    // Room for 120 MP × 3 × 16 bit plus alpha. The intermediate limit also
    // bounds a single strip, and Lightroom writes uncompressed exports as
    // one strip (272 MB for 45 MP RGB16), so it must not be smaller.
    limits.decoding_buffer_size = (MAX_PIXELS as usize).saturating_mul(8);
    limits.intermediate_buffer_size = limits.decoding_buffer_size;
    limits.ifd_value_size = 32 << 20;
    let mut dec = tiff::decoder::Decoder::new(Cursor::new(bytes))
        .map_err(tiff_err)?
        .with_limits(limits);

    let (width, height) = dec.dimensions().map_err(tiff_err)?;
    check_dimensions(width, height)?;

    // Color profile and orientation straight from the directory: a failure of
    // the (stricter, budgeted) metadata parser must never turn a wide-gamut
    // image into an untagged "sRGB" one or drop its rotation.
    let mut metadata = metadata;
    if dec.find_tag(Tag::IccProfile).map_err(tiff_err)?.is_some() {
        let icc = dec.get_tag_u8_vec(Tag::IccProfile).map_err(|e| {
            Error::Malformed(format!("the embedded ICC profile cannot be read ({e})"))
        })?;
        metadata.icc = Some(icc);
    }
    let orientation: u16 = dec
        .find_tag_unsigned(Tag::Orientation)
        .map_err(tiff_err)?
        .filter(|o| (1..=8).contains(o))
        .unwrap_or(1);

    let compression: u16 = dec
        .find_tag_unsigned(Tag::Compression)
        .map_err(tiff_err)?
        .unwrap_or(1);
    let photometric: Option<u16> = dec
        .find_tag_unsigned(Tag::PhotometricInterpretation)
        .map_err(tiff_err)?;
    let sample_format: Vec<u16> = dec
        .find_tag_unsigned_vec(Tag::SampleFormat)
        .map_err(tiff_err)?
        .unwrap_or_default();
    if sample_format.contains(&3) {
        // 32-bit float (HDR exports) or 16-bit half float (darktable).
        return Err(Error::UnsupportedTiff(
            "floating-point samples (16- or 32-bit float) are not supported. Export 16-bit unsigned integer instead (8-bit works too)."
                .into(),
        ));
    }
    if sample_format.contains(&2) {
        return Err(Error::UnsupportedTiff(
            "signed integer samples are not supported. Export 16-bit unsigned integer instead (8-bit works too)."
                .into(),
        ));
    }
    if let Some(f) = sample_format.iter().find(|&&f| f != 1) {
        return Err(Error::UnsupportedTiff(format!(
            "unsupported sample format {f}. Export 16-bit unsigned integer instead (8-bit works too)."
        )));
    }

    if matches!(compression, 6 | 7) {
        return Err(Error::UnsupportedTiff(
            "JPEG-compressed TIFF is already lossy and is not supported. Export with compression None or ZIP."
                .into(),
        ));
    }
    if !matches!(compression, 1 | 5 | 8 | 32946 | 32773) {
        return Err(Error::UnsupportedTiff(format!(
            "{} is not supported. Use None, LZW or ZIP.",
            compression_name(compression)
        )));
    }

    let colortype = dec.colortype().map_err(tiff_err)?;
    use tiff::ColorType as C;
    let (channels, has_alpha, bits, model) = match colortype {
        C::RGB(b) => (3u8, false, b, "RGB"),
        C::RGBA(b) => (3, true, b, "RGBA"),
        C::Gray(b) => (1, false, b, "Gray"),
        C::GrayA(b) => (1, true, b, "Gray+Alpha"),
        C::CMYK(_) | C::CMYKA(_) => {
            return Err(Error::UnsupportedColor(
                "CMYK TIFFs are print separations. Export RGB (sRGB, Display P3, Adobe RGB or ProPhoto RGB)."
                    .into(),
            ));
        }
        C::YCbCr(_) => {
            return Err(Error::UnsupportedTiff(
                "YCbCr-encoded TIFF is not supported. Export RGB.".into(),
            ));
        }
        C::Lab(_) => {
            return Err(Error::UnsupportedColor(
                "Lab TIFFs are not supported. Export RGB.".into(),
            ));
        }
        C::Palette(_) => {
            return Err(Error::UnsupportedTiff(
                "palette (indexed color) TIFFs are not supported. Export RGB.".into(),
            ));
        }
        // Gray plus one extra sample: the tiff crate reports it as multiband.
        C::Multiband {
            bit_depth,
            num_samples: 2,
        } if photometric == Some(1) => (1, true, bit_depth, "Gray+Alpha"),
        C::Multiband { num_samples, .. } => {
            return Err(Error::UnsupportedTiff(format!(
                "{num_samples} channels per pixel are not supported (layers or extra channels?). Flatten and export RGB."
            )));
        }
        other => {
            return Err(Error::UnsupportedTiff(format!(
                "color type {other:?} is not supported"
            )));
        }
    };
    if bits != 8 && bits != 16 {
        return Err(Error::UnsupportedTiff(format!(
            "{bits} bits per sample are not supported. Export 8 or 16 bits/component."
        )));
    }

    // ExtraSamples: 1 = associated (premultiplied) alpha, 2 = unassociated
    // alpha, 0 or missing = unspecified data, which is not transparency.
    let extra: Vec<u16> = dec
        .find_tag_unsigned_vec(Tag::ExtraSamples)
        .map_err(tiff_err)?
        .unwrap_or_default();
    let extra_kind = extra.first().copied().unwrap_or(0);
    let premultiplied = extra_kind == 1;
    let is_alpha = has_alpha && matches!(extra_kind, 1 | 2);

    let planar: u16 = dec
        .find_tag_unsigned(Tag::PlanarConfiguration)
        .map_err(tiff_err)?
        .unwrap_or(1);
    // tiff 0.11.3 mis-decodes separate-plane tiled images whose tiles do not
    // divide the image (it pads later planes with wrong rows and asserts).
    if planar == 2 && dec.get_chunk_type() == tiff::decoder::ChunkType::Tile {
        let (tw, th) = dec.chunk_dimensions();
        if tw == 0 || th == 0 || width % tw != 0 || height % th != 0 {
            return Err(Error::UnsupportedTiff(
                "tiled TIFFs with separate color planes and partial edge tiles are not supported. Re-save with contiguous (interleaved) channels or use the strips layout."
                    .into(),
            ));
        }
    }
    let stored_channels = channels as usize + usize::from(has_alpha);
    let expected = width as usize * height as usize * stored_channels;
    let fast = strip_layout(
        &mut dec,
        (width, height),
        stored_channels,
        bits,
        compression,
        photometric,
        planar,
    )?
    .map_or(Ok(None), |layout| strips::decode(bytes, &layout))?;
    let mut samples = match fast {
        Some(samples) => samples,
        None => {
            let mut result = tiff::decoder::DecodingResult::U8(Vec::new());
            let layout = dec.read_image_to_buffer(&mut result).map_err(tiff_err)?;
            let samples = match result {
                tiff::decoder::DecodingResult::U8(v) => Samples::U8(v),
                tiff::decoder::DecodingResult::U16(v) => Samples::U16(v),
                _ => return Err(Error::UnsupportedTiff("unsupported sample type".into())),
            };
            if samples.len() * usize::from(bits / 8) < layout.complete_len {
                return Err(Error::Malformed(
                    "the TIFF decoder returned too little data".into(),
                ));
            }
            samples
        }
    };
    if samples.len() != expected {
        return Err(Error::Malformed(format!(
            "decoded {} samples, expected {expected}",
            samples.len()
        )));
    }
    if planar == 2 && stored_channels > 1 {
        samples = interleave_planes(samples, stored_channels);
    }

    // WhiteIsZero is already inverted to BlackIsZero by the tiff crate
    // (decoder/image.rs); inverting again would produce a negative.

    let mut info = SourceInfo {
        format: "TIFF".into(),
        compression: compression_name(compression),
        bits_per_sample: bits,
        color_model: model.into(),
        alpha_flattened: false,
        warnings: Vec::new(),
    };
    if is_alpha {
        let (s, flattened) = drop_alpha(samples, channels as usize, premultiplied);
        samples = s;
        info.alpha_flattened = flattened;
        if flattened {
            warnings.push(
                "Transparent areas were flattened onto white (JPEG has no transparency).".into(),
            );
        }
    } else if has_alpha {
        samples = drop_extra_channel(samples, channels as usize);
        info.color_model = if channels == 1 { "Gray" } else { "RGB" }.into();
        warnings.push("An extra channel without transparency meaning was ignored.".into());
    }
    info.warnings = warnings;

    Ok(DecodedImage {
        width,
        height,
        channels,
        samples,
        orientation,
        metadata,
        info,
    })
}

/// The directory facts for [`strips::decode`], or `None` when the image is
/// not a plain striped Deflate TIFF (those go through the `tiff` crate).
#[allow(clippy::too_many_arguments)]
fn strip_layout(
    dec: &mut tiff::decoder::Decoder<Cursor<&[u8]>>,
    (width, height): (u32, u32),
    samples_per_pixel: usize,
    bits: u8,
    compression: u16,
    photometric: Option<u16>,
    planar: u16,
) -> Result<Option<strips::StripLayout>> {
    use tiff::tags::Tag;
    // LZW stays with the tiff crate: expanding the codes dominates there,
    // and this path measured no gain in WebAssembly.
    if !matches!(compression, 8 | 32946) {
        return Ok(None);
    }
    // WhiteIsZero (0) needs inverting; leave it and anything unusual to the
    // tiff crate.
    if dec.get_chunk_type() != tiff::decoder::ChunkType::Strip
        || !matches!(photometric, Some(1 | 2))
        || !matches!(planar, 1 | 2)
    {
        return Ok(None);
    }
    // The tiff crate reports RGB plus two or more extra samples as RGBA;
    // its own decoder then drops the surplus samples. Only take files whose
    // pixel stride is exactly the stored channels.
    let stored = dec
        .find_tag_unsigned::<u16>(Tag::SamplesPerPixel)
        .map_err(tiff_err)?
        .unwrap_or(1);
    if usize::from(stored) != samples_per_pixel {
        return Ok(None);
    }
    let predictor = match dec
        .find_tag_unsigned::<u16>(Tag::Predictor)
        .map_err(tiff_err)?
    {
        None | Some(1) => false,
        Some(2) => true,
        Some(_) => return Ok(None),
    };
    let rows_per_strip = dec
        .find_tag_unsigned::<u32>(Tag::RowsPerStrip)
        .map_err(tiff_err)?
        .unwrap_or(u32::MAX);
    let offsets = dec
        .find_tag_unsigned_vec::<u64>(Tag::StripOffsets)
        .map_err(tiff_err)?;
    let byte_counts = dec
        .find_tag_unsigned_vec::<u64>(Tag::StripByteCounts)
        .map_err(tiff_err)?;
    let (Some(offsets), Some(byte_counts)) = (offsets, byte_counts) else {
        return Ok(None);
    };
    Ok(Some(strips::StripLayout {
        width,
        height,
        samples_per_pixel,
        bits,
        planar: planar == 2,
        big_endian: dec.byte_order() == tiff::tags::ByteOrder::BigEndian,
        horizontal_predictor: predictor,
        rows_per_strip,
        offsets,
        byte_counts,
    }))
}

// ---------------------------------------------------------------- PNG

fn png_err(e: png::DecodingError) -> Error {
    match e {
        png::DecodingError::LimitsExceeded => Error::TooLarge("PNG exceeds decoder limits".into()),
        png::DecodingError::IoError(io) => {
            Error::Malformed(format!("unexpected end of PNG ({io})"))
        }
        other => Error::Malformed(format!("PNG: {other}")),
    }
}

fn decode_png(bytes: &[u8]) -> Result<DecodedImage> {
    let limits = png::Limits {
        bytes: (MAX_PIXELS as usize).saturating_mul(8),
    };
    let mut dec = png::Decoder::new_with_limits(Cursor::new(bytes), limits);
    dec.set_transformations(png::Transformations::EXPAND);
    let mut reader = dec.read_info().map_err(png_err)?;
    let (width, height) = {
        let i = reader.info();
        (i.width, i.height)
    };
    check_dimensions(width, height)?;
    let mut warnings = Vec::new();
    if reader.info().animation_control.is_some() {
        warnings.push("animated PNG: only the first (default) image was converted".to_owned());
    }
    let (color, depth) = reader.output_color_type();
    let size = reader
        .output_buffer_size()
        .ok_or_else(|| Error::TooLarge("PNG output buffer size overflows".into()))?;
    let oom = || Error::OutOfMemory(format!("{} MB for PNG pixels", size >> 20));
    let samples = if depth == png::BitDepth::Sixteen {
        // Decode straight into the u16 buffer (no second copy), then fix
        // the byte order: PNG stores 16-bit samples big-endian.
        let mut v: Vec<u16> = Vec::new();
        v.try_reserve_exact(size.div_ceil(2)).map_err(|_| oom())?;
        v.resize(size.div_ceil(2), 0);
        let frame = reader
            .next_frame(bytemuck::cast_slice_mut(&mut v))
            .map_err(png_err)?;
        v.truncate(frame.buffer_size() / 2);
        for x in &mut v {
            *x = u16::from_be(*x);
        }
        Samples::U16(v)
    } else {
        let mut buf = Vec::new();
        buf.try_reserve_exact(size).map_err(|_| oom())?;
        buf.resize(size, 0);
        let frame = reader.next_frame(&mut buf).map_err(png_err)?;
        buf.truncate(frame.buffer_size());
        Samples::U8(buf)
    };
    // Read trailing chunks (XMP/eXIf may follow the image data).
    if let Err(e) = reader.finish() {
        warnings.push(format!("ignored damaged data after the image: {e}"));
    }

    let info = reader.info();
    let (channels, has_alpha, model) = match color {
        png::ColorType::Rgb => (3u8, false, "RGB"),
        png::ColorType::Rgba => (3, true, "RGBA"),
        png::ColorType::Grayscale => (1, false, "Gray"),
        png::ColorType::GrayscaleAlpha => (1, true, "Gray+Alpha"),
        png::ColorType::Indexed => {
            return Err(Error::Malformed("palette was not expanded".into()));
        }
    };
    let bits = match depth {
        png::BitDepth::Sixteen => 16,
        _ => 8,
    };

    // Metadata: eXIf is a TIFF structure; iCCP and XMP live in their own chunks.
    let mut metadata = match info.exif_metadata.as_deref() {
        Some(exif) => match SourceMetadata::from_exif_block(exif) {
            Ok(m) => m,
            Err(e) => {
                warnings.push(format!("EXIF could not be read and was skipped: {e}"));
                SourceMetadata::default()
            }
        },
        None => SourceMetadata::default(),
    };
    metadata.xmp = None;
    if let Some(chunk) = info
        .utf8_text
        .iter()
        .find(|c| c.keyword == "XML:com.adobe.xmp")
    {
        // Bounded decompression: a tiny compressed chunk could otherwise
        // expand to gigabytes.
        let mut chunk = chunk.clone();
        match chunk
            .decompress_text_with_limit(MAX_TEXT_BYTES)
            .and_then(|()| chunk.get_text())
        {
            Ok(text) => metadata.xmp = Some(text.into_bytes()),
            Err(e) => warnings.push(format!("XMP could not be read and was skipped: {e}")),
        }
    }

    // Color declarations, highest precedence first (PNG 3rd edition):
    // cICP, then iCCP, then sRGB, then gAMA/cHRM.
    metadata.icc = None;
    let mut declared = false;
    if let Some(cicp) = &info.coding_independent_code_points {
        // Only full-range sRGB (primaries 1, transfer 13, RGB) is representable.
        if !(cicp.color_primaries == 1
            && cicp.transfer_function == 13
            && cicp.matrix_coefficients == 0
            && cicp.is_video_full_range_image)
        {
            return Err(Error::UnsupportedColor(format!(
                "PNG declares a color space via cICP that is not full-range sRGB (primaries {}, transfer {}, matrix {}, full range {}). Convert it to an ICC-tagged sRGB, Display P3 or Adobe RGB image first.",
                cicp.color_primaries,
                cicp.transfer_function,
                cicp.matrix_coefficients,
                cicp.is_video_full_range_image
            )));
        }
        declared = true; // sRGB: any iCCP is superseded.
    }
    if !declared && let Some(icc) = info.icc_profile.as_deref() {
        match crate::color::identify(icc, channels) {
            crate::color::SourceProfile::Unusable { reason } => {
                warnings.push(format!(
                    "{reason}; the PNG's other color declarations are used instead"
                ));
            }
            _ => {
                metadata.icc = Some(icc.to_vec());
                declared = true;
            }
        }
    }
    if !declared && info.srgb.is_some() {
        declared = true;
    }
    if !declared {
        // gAMA/cHRM alone: accept only values close to sRGB (gamma 1/2.2 ≈
        // 0.45455, Rec.709 primaries, D65); otherwise the image would be misread.
        if let Some(gamma) = info.gama_chunk.or(info.source_gamma) {
            let g = gamma.into_value();
            if (g - 0.45455).abs() > 0.01 {
                return Err(Error::UnsupportedColor(format!(
                    "PNG declares gamma {g:.4} without a usable ICC profile; only sRGB-like gamma is supported."
                )));
            }
        }
        if let Some(c) = info.chrm_chunk.or(info.source_chromaticities) {
            let srgb = [(0.3127, 0.3290), (0.64, 0.33), (0.30, 0.60), (0.15, 0.06)];
            let got = [c.white, c.red, c.green, c.blue];
            let off = got.iter().zip(srgb).any(|(&(x, y), (sx, sy))| {
                (x.into_value() - sx).abs() > 0.01 || (y.into_value() - sy).abs() > 0.01
            });
            if off {
                return Err(Error::UnsupportedColor(
                    "PNG declares non-sRGB primaries (cHRM) without a usable ICC profile.".into(),
                ));
            }
        }
    }
    let orientation = metadata.orientation();

    let mut out = DecodedImage {
        width,
        height,
        channels,
        samples,
        orientation,
        metadata,
        info: SourceInfo {
            format: "PNG".into(),
            compression: "Deflate".into(),
            bits_per_sample: bits,
            color_model: model.into(),
            alpha_flattened: false,
            warnings: Vec::new(),
        },
    };
    if has_alpha {
        let (s, flattened) = drop_alpha(out.samples, channels as usize, false);
        out.samples = s;
        out.info.alpha_flattened = flattened;
        if flattened {
            warnings.push(
                "Transparent areas were flattened onto white (JPEG has no transparency).".into(),
            );
        }
    }
    out.info.warnings = warnings;
    Ok(out)
}

/// Remove a trailing extra channel without compositing.
fn drop_extra_channel(samples: Samples, color_channels: usize) -> Samples {
    fn go<T: Copy>(v: &[T], c: usize) -> Vec<T> {
        v.chunks_exact(c + 1)
            .flat_map(|px| px[..c].iter().copied())
            .collect()
    }
    match samples {
        Samples::U8(v) => Samples::U8(go(&v, color_channels)),
        Samples::U16(v) => Samples::U16(go(&v, color_channels)),
    }
}

/// Planar TIFF data comes as consecutive planes (RRR…GGG…BBB…).
fn interleave_planes(samples: Samples, planes: usize) -> Samples {
    fn go<T: Copy + Default>(v: &[T], planes: usize) -> Vec<T> {
        let n = v.len() / planes;
        let mut out = vec![T::default(); v.len()];
        for p in 0..planes {
            for (i, &s) in v[p * n..(p + 1) * n].iter().enumerate() {
                out[i * planes + p] = s;
            }
        }
        out
    }
    match samples {
        Samples::U8(v) => Samples::U8(go(&v, planes)),
        Samples::U16(v) => Samples::U16(go(&v, planes)),
    }
}

// ---------------------------------------------------------------- alpha

/// Remove the alpha channel. Non-opaque pixels are composited onto white in
/// the stored (gamma-encoded) space, as most image editors do for JPEG export.
/// Returns whether any pixel was not fully opaque.
fn drop_alpha(samples: Samples, color_channels: usize, premultiplied: bool) -> (Samples, bool) {
    fn go<T: Copy + Into<f64>>(
        v: &[T],
        c: usize,
        max: f64,
        premultiplied: bool,
        conv: impl Fn(f64) -> T,
    ) -> (Vec<T>, bool) {
        let stride = c + 1;
        let mut out = Vec::with_capacity(v.len() / stride * c);
        let mut flattened = false;
        for px in v.chunks_exact(stride) {
            let a: f64 = px[c].into();
            if a >= max {
                out.extend_from_slice(&px[..c]);
                continue;
            }
            flattened = true;
            let alpha = a / max;
            for &s in &px[..c] {
                let s: f64 = s.into();
                let fg = if premultiplied { s } else { s * alpha };
                out.push(conv((fg + (1.0 - alpha) * max).round().clamp(0.0, max)));
            }
        }
        (out, flattened)
    }
    match samples {
        Samples::U8(v) => {
            let (o, f) = go(&v, color_channels, 255.0, premultiplied, |x| x as u8);
            (Samples::U8(o), f)
        }
        Samples::U16(v) => {
            let (o, f) = go(&v, color_channels, 65535.0, premultiplied, |x| x as u16);
            (Samples::U16(o), f)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_signatures() {
        assert_eq!(sniff(b"II*\0rest"), Some(Format::Tiff));
        assert_eq!(sniff(b"MM\0*rest"), Some(Format::Tiff));
        assert_eq!(sniff(b"\x89PNG\r\n\x1a\nxx"), Some(Format::Png));
        assert_eq!(sniff(b"\xff\xd8\xff"), None);
        assert_eq!(sniff(b""), None);
    }

    #[test]
    fn rejects_unknown_formats_with_guidance() {
        let e = decode(b"GIF89a....").unwrap_err();
        assert_eq!(e.code(), "unsupported-format");
        assert!(e.to_string().contains("TIFF"));
    }

    #[test]
    fn dimension_limits() {
        assert!(check_dimensions(6000, 4000).is_ok());
        assert_eq!(check_dimensions(0, 10).unwrap_err().code(), "malformed");
        assert_eq!(
            check_dimensions(70_000, 10).unwrap_err().code(),
            "too-large"
        );
        assert_eq!(
            check_dimensions(20_000, 20_000).unwrap_err().code(),
            "too-large"
        );
    }

    #[test]
    fn opaque_alpha_is_dropped_losslessly() {
        let (s, f) = drop_alpha(Samples::U16(vec![1, 2, 3, 65535, 4, 5, 6, 65535]), 3, false);
        assert_eq!(s, Samples::U16(vec![1, 2, 3, 4, 5, 6]));
        assert!(!f);
    }

    #[test]
    fn transparent_alpha_is_flattened_onto_white() {
        let (s, f) = drop_alpha(
            Samples::U8(vec![0, 0, 0, 0, 0, 0, 0, 255, 100, 100, 100, 128]),
            3,
            false,
        );
        assert!(f);
        let Samples::U8(v) = s else { panic!() };
        assert_eq!(&v[..6], &[255, 255, 255, 0, 0, 0]);
        // 100 * 128/255 + 255 * (1 - 128/255) = 177.2
        assert_eq!(&v[6..], &[177, 177, 177]);
    }
}
