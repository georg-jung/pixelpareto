//! Target-quality encoding: the smallest JPEG whose measured SSIMULACRA2
//! reaches a target.
//!
//! - Closed loop: every candidate is encoded, decoded and measured exactly
//!   as in `metrics` (no corpus-calibrated guess).
//! - Bounded: at most [`MAX_ATTEMPTS`] encodes.
//! - Robust to non-monotonic steps (trellis, AQ): all candidates are kept and
//!   the smallest one that meets the target wins, wherever it came from.
//! - Chroma subsampling is fixed for the whole search (switching it inside
//!   the loop makes the score jump).
//!
//! The result is the smallest *passing attempt*, not a proven optimum.

use crate::encode::{EncodeInput, EncodeParams, encode};
use crate::metrics::{Metrics, measure};
use crate::settings::Chroma;
use crate::{Error, Result};

pub const MAX_ATTEMPTS: usize = 7;
pub const MIN_QUALITY: f32 = 30.0;
pub const MAX_QUALITY: f32 = 100.0;
/// Stop once a passing candidate is within this many points of the target.
pub const SCORE_TOLERANCE: f64 = 0.75;

/// `Chroma::Auto` in target mode: full chroma for high targets.
pub fn resolve_chroma(chroma: Chroma, target: f32) -> Chroma {
    match chroma {
        Chroma::Auto if target >= 75.0 => Chroma::S444,
        Chroma::Auto => Chroma::S420,
        other => other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub quality: f32,
    pub bytes: usize,
    pub ssimulacra2: f64,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetReport {
    pub target: f32,
    /// Whether the chosen JPEG meets the target.
    pub reached: bool,
    pub chosen_quality: f32,
    pub attempts: Vec<Attempt>,
}

struct Kept {
    jpeg: Vec<u8>,
    metrics: Metrics,
    quality: f32,
}

pub struct TargetResult {
    pub jpeg: Vec<u8>,
    pub metrics: Metrics,
    pub params: EncodeParams,
    pub report: TargetReport,
}

/// Search the quality that reaches `target` with the fewest bytes.
/// `params.quality` is the starting point; `params.chroma` must be resolved.
pub fn search(
    input: &EncodeInput<'_>,
    params: &EncodeParams,
    target: f32,
    progress: &mut dyn FnMut(f32),
) -> Result<TargetResult> {
    if !(target.is_finite() && (1.0..=100.0).contains(&target)) {
        return Err(Error::InvalidSettings(format!(
            "target SSIMULACRA2 must be 1–100, got {target}"
        )));
    }
    let t = f64::from(target);
    // Every attempt's numbers, but at most two JPEGs: the smallest passing
    // one and, while none passes, the best-scoring one (peak memory).
    let mut attempts: Vec<(f32, usize, Metrics)> = Vec::new();
    let mut best_pass: Option<Kept> = None;
    let mut best_score: Option<Kept> = None;
    // Returns the quality actually evaluated (rounded) and its score.
    let mut try_q = |q: f32| -> Result<(f32, f64)> {
        let q = ((q * 2.0).round() / 2.0).clamp(MIN_QUALITY, MAX_QUALITY);
        if let Some((_, _, m)) = attempts.iter().find(|(cq, _, _)| *cq == q) {
            return Ok((q, m.ssimulacra2));
        }
        let p = EncodeParams {
            quality: q,
            ..*params
        };
        let jpeg = encode(input, &p, &mut |_| {})?;
        let m = measure(input, &jpeg)?;
        let s = m.ssimulacra2;
        attempts.push((q, jpeg.len(), m));
        let kept = Kept {
            jpeg,
            metrics: m,
            quality: q,
        };
        if s >= t {
            // First of equally small ones wins.
            if best_pass
                .as_ref()
                .is_none_or(|b| kept.jpeg.len() < b.jpeg.len())
            {
                best_pass = Some(kept);
            }
            best_score = None;
        } else if best_pass.is_none()
            && best_score
                .as_ref()
                .is_none_or(|b| s >= b.metrics.ssimulacra2)
        {
            // Last of equally good ones wins.
            best_score = Some(kept);
        }
        Ok((q, s))
    };

    // Bracket [lo, hi] in quality with score(lo) < t <= score(hi).
    let mut lo: Option<(f32, f64)> = None;
    let mut hi: Option<(f32, f64)> = None;
    let mut q = params.quality.clamp(MIN_QUALITY, MAX_QUALITY);
    for attempt in 0..MAX_ATTEMPTS {
        progress(attempt as f32 / MAX_ATTEMPTS as f32);
        // Keep the last attempt for the maximum quality if nothing passed yet.
        if attempt == MAX_ATTEMPTS - 1 && hi.is_none() {
            q = MAX_QUALITY;
        }
        let (evaluated, s) = try_q(q)?;
        if s >= t {
            if hi.is_none_or(|(hq, _)| evaluated < hq) {
                hi = Some((evaluated, s));
            }
            if s - t <= SCORE_TOLERANCE {
                break;
            }
        } else if lo.is_none_or(|(lq, _)| evaluated > lq) {
            lo = Some((evaluated, s));
        }
        q = match (lo, hi) {
            (Some((lq, ls)), Some((hq, hs))) => {
                if hq - lq <= 0.5 {
                    break;
                }
                // Secant step inside the bracket, kept away from its ends.
                let guess = if hs > ls {
                    lq + ((t - ls) / (hs - ls)) as f32 * (hq - lq)
                } else {
                    0.5 * (lq + hq)
                };
                guess.clamp(lq + 0.25 * (hq - lq), hq - 0.25 * (hq - lq))
            }
            // Below target: step up, more when far away.
            (Some((lq, ls)), None) => {
                if lq >= MAX_QUALITY {
                    break;
                }
                (lq + ((t - ls) as f32 * 1.5).clamp(2.0, 15.0)).min(MAX_QUALITY)
            }
            // Above target: step down.
            (None, Some((hq, hs))) => {
                if hq <= MIN_QUALITY {
                    break;
                }
                (hq - ((hs - t) as f32 * 1.5).clamp(2.0, 20.0)).max(MIN_QUALITY)
            }
            (None, None) => unreachable!(),
        };
    }
    progress(1.0);

    let attempts: Vec<Attempt> = attempts
        .iter()
        .map(|(q, bytes, m)| Attempt {
            quality: *q,
            bytes: *bytes,
            ssimulacra2: m.ssimulacra2,
        })
        .collect();
    let reached = best_pass.is_some();
    // Unreachable target: deliver the best-scoring attempt, flagged.
    let Kept {
        jpeg,
        metrics,
        quality,
    } = best_pass.or(best_score).expect("at least one attempt");
    Ok(TargetResult {
        jpeg,
        metrics,
        params: EncodeParams { quality, ..*params },
        report: TargetReport {
            target,
            reached,
            chosen_quality: quality,
            attempts,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{Effort, Progressive};
    use crate::synth::photo_like;

    fn params(q: f32) -> EncodeParams {
        EncodeParams {
            quality: q,
            chroma: Some(Chroma::S444),
            progressive: Progressive::Standard,
            effort: Effort::Fast,
            adaptive_quantization: true,
        }
    }

    #[test]
    fn finds_a_passing_candidate_smaller_than_the_starting_point_when_possible() {
        let img = photo_like(160, 120, 3);
        let input = EncodeInput {
            width: 160,
            height: 120,
            channels: 3,
            samples: &img.samples,
        };
        let start = measure(&input, &encode(&input, &params(95.0), &mut |_| {}).unwrap()).unwrap();
        // A target well below what q95 achieves: result must pass and be smaller.
        let target = (start.ssimulacra2 - 8.0) as f32;
        let r = search(&input, &params(95.0), target, &mut |_| {}).unwrap();
        assert!(r.report.reached, "{:?}", r.report);
        assert!(r.metrics.ssimulacra2 >= f64::from(target));
        assert!(r.report.chosen_quality < 95.0, "{:?}", r.report);
        assert!(r.report.attempts.len() <= MAX_ATTEMPTS);
        // The chosen one is the smallest passing attempt.
        let min_pass = r
            .report
            .attempts
            .iter()
            .filter(|a| a.ssimulacra2 >= f64::from(target))
            .map(|a| a.bytes)
            .min();
        assert_eq!(Some(r.jpeg.len()), min_pass);
    }

    #[test]
    fn unreachable_target_is_reported_not_faked() {
        let img = photo_like(64, 48, 1);
        let input = EncodeInput {
            width: 64,
            height: 48,
            channels: 3,
            samples: &img.samples,
        };
        let r = search(&input, &params(90.0), 99.9, &mut |_| {}).unwrap();
        assert!(!r.report.reached);
        assert!(r.metrics.ssimulacra2 < 99.9);
    }

    #[test]
    fn tries_maximum_quality_before_declaring_a_miss() {
        let img = photo_like(160, 120, 3);
        let input = EncodeInput {
            width: 160,
            height: 120,
            channels: 3,
            samples: &img.samples,
        };
        let s100 = measure(
            &input,
            &encode(&input, &params(100.0), &mut |_| {}).unwrap(),
        )
        .unwrap();
        // A target only q100 can reach must be reached.
        let target = (s100.ssimulacra2 - 0.05) as f32;
        let r = search(&input, &params(90.0), target, &mut |_| {}).unwrap();
        assert!(r.report.reached, "{:?}", r.report);
    }

    #[test]
    fn rejects_bad_targets() {
        let img = photo_like(8, 8, 1);
        let input = EncodeInput {
            width: 8,
            height: 8,
            channels: 3,
            samples: &img.samples,
        };
        assert!(search(&input, &params(90.0), 0.0, &mut |_| {}).is_err());
        assert!(search(&input, &params(90.0), f32::NAN, &mut |_| {}).is_err());
    }
}
