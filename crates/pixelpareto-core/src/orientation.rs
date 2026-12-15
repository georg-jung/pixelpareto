//! EXIF orientation normalization.
//!
//! The output JPEG is always stored upright with orientation 1, so it looks
//! right in every viewer, including those that ignore the EXIF tag. The
//! transform is lossless (pure pixel reordering).

use crate::decode::{DecodedImage, Samples};

/// Rotate/mirror `image` so that it is upright. `orientation` is the EXIF
/// value 1–8; anything else is treated as 1.
pub fn make_upright(image: &mut DecodedImage, orientation: u16) {
    if !(2..=8).contains(&orientation) {
        return;
    }
    let (w, h, c) = (
        image.width as usize,
        image.height as usize,
        image.channels as usize,
    );
    let samples = std::mem::replace(&mut image.samples, Samples::U8(Vec::new()));
    image.samples = match samples {
        Samples::U8(v) => Samples::U8(transform(&v, w, h, c, orientation)),
        Samples::U16(v) => Samples::U16(transform(&v, w, h, c, orientation)),
    };
    if swaps_axes(orientation) {
        std::mem::swap(&mut image.width, &mut image.height);
    }
}

/// Orientations 5–8 swap width and height.
pub fn swaps_axes(orientation: u16) -> bool {
    (5..=8).contains(&orientation)
}

/// Upright dimensions for stored dimensions and an orientation.
pub fn upright_dimensions(width: u32, height: u32, orientation: u16) -> (u32, u32) {
    if swaps_axes(orientation) {
        (height, width)
    } else {
        (width, height)
    }
}

fn transform<T: Copy>(src: &[T], w: usize, h: usize, c: usize, orientation: u16) -> Vec<T> {
    let (dw, dh) = if swaps_axes(orientation) {
        (h, w)
    } else {
        (w, h)
    };
    let mut out = Vec::with_capacity(src.len());
    for y in 0..dh {
        for x in 0..dw {
            // Source coordinate of output pixel (x, y), per the EXIF 2.32 spec
            // figures for each orientation value.
            let (sx, sy) = match orientation {
                2 => (w - 1 - x, y),         // mirror horizontal
                3 => (w - 1 - x, h - 1 - y), // rotate 180
                4 => (x, h - 1 - y),         // mirror vertical
                5 => (y, x),                 // transpose
                6 => (y, h - 1 - x),         // rotate 90 CW
                7 => (w - 1 - y, h - 1 - x), // transverse
                8 => (w - 1 - y, x),         // rotate 270 CW
                _ => (x, y),
            };
            let i = (sy * w + sx) * c;
            out.extend_from_slice(&src[i..i + c]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 3×2 single-channel image:
    /// ```text
    /// 1 2 3
    /// 4 5 6
    /// ```
    /// For each orientation, the *stored* image is what a camera would write
    /// for a scene that looks like the grid above when displayed correctly.
    /// So applying the transform to the stored data must give back the grid.
    const UPRIGHT: [u8; 6] = [1, 2, 3, 4, 5, 6];

    fn stored(orientation: u16) -> (Vec<u8>, usize, usize) {
        // Derived from the EXIF definitions, e.g. 6: "the 0th row is the
        // visual right-hand side, the 0th column is the visual top".
        match orientation {
            1 => (vec![1, 2, 3, 4, 5, 6], 3, 2),
            2 => (vec![3, 2, 1, 6, 5, 4], 3, 2),
            3 => (vec![6, 5, 4, 3, 2, 1], 3, 2),
            4 => (vec![4, 5, 6, 1, 2, 3], 3, 2),
            5 => (vec![1, 4, 2, 5, 3, 6], 2, 3),
            6 => (vec![3, 6, 2, 5, 1, 4], 2, 3),
            7 => (vec![6, 3, 5, 2, 4, 1], 2, 3),
            8 => (vec![4, 1, 5, 2, 6, 3], 2, 3),
            _ => unreachable!(),
        }
    }

    #[test]
    fn every_orientation_restores_the_upright_image() {
        for o in 1..=8u16 {
            let (data, w, h) = stored(o);
            let out = if o == 1 {
                data.clone()
            } else {
                transform(&data, w, h, 1, o)
            };
            assert_eq!(out, UPRIGHT, "orientation {o}");
            assert_eq!(
                upright_dimensions(w as u32, h as u32, o),
                (3, 2),
                "orientation {o}"
            );
        }
    }

    #[test]
    fn multi_channel_pixels_stay_together() {
        // 2×1 RGB image rotated 90° CW becomes 1×2.
        let src = [10u16, 11, 12, 20, 21, 22];
        let out = transform(&src, 2, 1, 3, 6);
        assert_eq!(out, vec![10, 11, 12, 20, 21, 22]);
        let out = transform(&src, 2, 1, 3, 8);
        assert_eq!(out, vec![20, 21, 22, 10, 11, 12]);
    }

    #[test]
    fn invalid_orientation_is_identity() {
        let mut img = crate::decode::DecodedImage {
            width: 2,
            height: 1,
            channels: 1,
            samples: Samples::U8(vec![1, 2]),
            orientation: 1,
            metadata: Default::default(),
            info: Default::default(),
        };
        make_upright(&mut img, 0);
        make_upright(&mut img, 9);
        assert_eq!(img.samples, Samples::U8(vec![1, 2]));
        make_upright(&mut img, 6);
        assert_eq!((img.width, img.height), (1, 2));
    }
}
