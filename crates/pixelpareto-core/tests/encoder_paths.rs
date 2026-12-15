//! zenjpeg switches from its rate-distortion trellis to an older one when
//! the retained raw DCT would exceed 128 MiB, and adaptive quantization has
//! no effect on the older path. These tests pin that switch right below and
//! above the threshold, so a zenjpeg update that moves it (or makes AQ work
//! there) is noticed, and check that `encode::trellis` (shown in the
//! conversion report) predicts it.

use pixelpareto_core::encode::{EncodeInput, EncodeParams, Trellis, encode, trellis};
use pixelpareto_core::settings::{Chroma, Effort, Progressive};
use pixelpareto_core::synth::photo_like;

fn params(chroma: Chroma, effort: Effort, aq: bool) -> EncodeParams {
    EncodeParams {
        quality: 90.0,
        chroma: Some(chroma),
        progressive: Progressive::Standard,
        effort,
        adaptive_quantization: aq,
    }
}

/// Does turning adaptive quantization off change the output?
fn aq_matters(width: u32, height: u32, chroma: Chroma, effort: Effort) -> bool {
    let img = photo_like(width, height, 7);
    let input = EncodeInput {
        width,
        height,
        channels: 3,
        samples: &img.samples,
    };
    let on = encode(&input, &params(chroma, effort, true), &mut |_| {}).unwrap();
    let off = encode(&input, &params(chroma, effort, false), &mut |_| {}).unwrap();
    on != off
}

// 4:4:4 needs 3 × 128 bytes per 8×8 block; the cap allows 349,525 blocks.
const BELOW: (u32, u32) = (5440, 4096); // 348,160 blocks, 22.3 MP
const ABOVE: (u32, u32) = (5504, 4096); // 352,256 blocks, 22.5 MP

#[test]
fn trellis_prediction_matches_the_threshold() {
    let p = params(Chroma::S444, Effort::Balanced, true);
    assert_eq!(trellis(BELOW.0, BELOW.1, &p), Trellis::Rdo);
    assert_eq!(trellis(ABOVE.0, ABOVE.1, &p), Trellis::Legacy);
    // 4:2:0 halves the chroma blocks: 24 MP stays on the RDO trellis.
    assert_eq!(
        trellis(6000, 4000, &params(Chroma::S420, Effort::Balanced, true)),
        Trellis::Rdo
    );
    assert_eq!(
        trellis(6000, 4000, &params(Chroma::S444, Effort::Fast, true)),
        Trellis::None
    );
}

#[test]
fn adaptive_quantization_switches_off_exactly_at_the_threshold() {
    assert!(
        aq_matters(BELOW.0, BELOW.1, Chroma::S444, Effort::Balanced),
        "AQ should change the output on the RDO trellis"
    );
    assert!(
        !aq_matters(ABOVE.0, ABOVE.1, Chroma::S444, Effort::Balanced),
        "zenjpeg now applies AQ on its legacy trellis: update encode::trellis, the report and docs"
    );
}
