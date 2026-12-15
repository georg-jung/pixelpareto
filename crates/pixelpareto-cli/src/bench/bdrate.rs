//! Rate differences at equal quality, per image, and their statistics.
//!
//! Method (docs/benchmarks.md, "Method"):
//! 1. Per image and encoder, the measured (bits, score) points are reduced to
//!    their rate–quality frontier ([`frontier`]): sorted by rate, each point
//!    must score higher than every cheaper one. This makes log-rate a
//!    function of the score.
//! 2. Log-rate is interpolated linearly in the score between frontier points.
//! 3. The Bjøntegaard delta rate ([`bd_rate`]) is the mean log-rate
//!    difference over the score range both curves cover (optionally narrowed
//!    to a window), converted to percent: `exp(mean) − 1`. Negative means the
//!    tested encoder needs fewer bits for the same score.
//! 4. Only then are images aggregated ([`summarize`]): median, mean,
//!    percentiles, percentile-bootstrap confidence intervals, share of images
//!    won and lost, and the worst regression.
//!
//! The classic Bjøntegaard method fits a cubic polynomial through four
//! points; with ~10 points per curve, piecewise-linear interpolation is
//! robust and cannot overshoot.

/// One encode: rate (any unit proportional to bits, e.g. bits per pixel) and
/// quality score (higher is better).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RdPoint {
    pub rate: f64,
    pub score: f64,
}

/// The rate–quality frontier: points sorted by rate, each scoring strictly
/// higher than all cheaper points. Points with a non-positive or non-finite
/// rate, or a non-finite score, are dropped.
pub fn frontier(points: &[RdPoint]) -> Vec<RdPoint> {
    let mut pts: Vec<RdPoint> = points
        .iter()
        .copied()
        .filter(|p| p.rate.is_finite() && p.rate > 0.0 && p.score.is_finite())
        .collect();
    // Cheapest first; among equal rates the best score first.
    pts.sort_by(|a, b| a.rate.total_cmp(&b.rate).then(b.score.total_cmp(&a.score)));
    let mut out: Vec<RdPoint> = Vec::with_capacity(pts.len());
    for p in pts {
        if out.last().is_none_or(|last| p.score > last.score) {
            out.push(p);
        }
    }
    out
}

/// Score range covered by a frontier.
fn span(curve: &[RdPoint]) -> Option<(f64, f64)> {
    Some((curve.first()?.score, curve.last()?.score))
}

/// ∫ ln(rate) d(score) over `[lo, hi]`, with ln(rate) linear in the score
/// between frontier points. `[lo, hi]` must lie within the curve's range.
fn integral_log_rate(curve: &[RdPoint], lo: f64, hi: f64) -> f64 {
    curve
        .windows(2)
        .map(|w| {
            let (a, b) = (w[0], w[1]);
            let (s0, s1) = (a.score.max(lo), b.score.min(hi));
            if s1 <= s0 {
                return 0.0;
            }
            let (la, lb) = (a.rate.ln(), b.rate.ln());
            let at = |s: f64| la + (lb - la) * (s - a.score) / (b.score - a.score);
            0.5 * (at(s0) + at(s1)) * (s1 - s0)
        })
        .sum()
}

/// A BD-rate result and the score range it was computed over.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BdRate {
    /// Percent; negative = the tested encoder needs fewer bits.
    pub percent: f64,
    pub lo: f64,
    pub hi: f64,
}

/// Rate difference of `test` relative to `anchor` at equal score, averaged
/// over the score range both cover (intersected with `window`, if given).
/// `None` if that range is narrower than `min_overlap` score points or a
/// curve has fewer than two frontier points.
pub fn bd_rate(
    test: &[RdPoint],
    anchor: &[RdPoint],
    window: Option<(f64, f64)>,
    min_overlap: f64,
) -> Option<BdRate> {
    let (t, a) = (frontier(test), frontier(anchor));
    if t.len() < 2 || a.len() < 2 {
        return None;
    }
    let ((t0, t1), (a0, a1)) = (span(&t)?, span(&a)?);
    let (mut lo, mut hi) = (t0.max(a0), t1.min(a1));
    if let Some((w0, w1)) = window {
        lo = lo.max(w0);
        hi = hi.min(w1);
    }
    let width = hi - lo;
    if width.is_nan() || width <= 0.0 || width < min_overlap {
        return None;
    }
    let mean = (integral_log_rate(&t, lo, hi) - integral_log_rate(&a, lo, hi)) / (hi - lo);
    Some(BdRate {
        percent: mean.exp_m1() * 100.0,
        lo,
        hi,
    })
}

/// Percentile of sorted data, linear between closest ranks (the common
/// "type 7" definition: R, NumPy and spreadsheet defaults). `p` in [0, 1].
pub fn percentile(sorted: &[f64], p: f64) -> f64 {
    assert!(!sorted.is_empty(), "percentile of no data");
    let h = (sorted.len() - 1) as f64 * p.clamp(0.0, 1.0);
    let (i, frac) = (h.floor() as usize, h - h.floor());
    match sorted.get(i + 1) {
        Some(&next) => sorted[i] + frac * (next - sorted[i]),
        None => sorted[i],
    }
}

/// Median (`None` for no data).
pub fn median(mut v: Vec<f64>) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(f64::total_cmp);
    Some(percentile(&v, 0.5))
}

fn sorted(v: &[f64]) -> Vec<f64> {
    let mut s = v.to_vec();
    s.sort_by(f64::total_cmp);
    s
}

fn mean(v: &[f64]) -> f64 {
    v.iter().sum::<f64>() / v.len() as f64
}

/// Deterministic PRNG for the bootstrap (SplitMix64), so reports are
/// reproducible.
struct SplitMix(u64);

impl SplitMix {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        // Multiply-shift: unbiased enough for n far below 2^32.
        (((self.next() >> 32) * n as u64) >> 32) as usize
    }
}

/// Aggregate of per-image BD-rates (percent).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Summary {
    pub n: usize,
    pub median: f64,
    pub mean: f64,
    pub p10: f64,
    pub p90: f64,
    /// Percentile-bootstrap 95 % confidence intervals.
    pub median_ci: (f64, f64),
    pub mean_ci: (f64, f64),
    /// Images where the tested encoder needs fewer bits (< 0) / more (> 0).
    pub wins: usize,
    pub losses: usize,
    /// Largest BD-rate: the image where the tested encoder does worst.
    pub worst: f64,
}

/// Summarize per-image BD-rates; `None` for no data. `resamples` (≥ 1)
/// bootstrap draws, each resampling all images with replacement.
pub fn summarize(values: &[f64], resamples: usize, seed: u64) -> Option<Summary> {
    if values.is_empty() || resamples == 0 {
        return None;
    }
    let s = sorted(values);
    let mut rng = SplitMix(seed);
    let (mut medians, mut means) = (Vec::with_capacity(resamples), Vec::with_capacity(resamples));
    let mut draw = vec![0.0; values.len()];
    for _ in 0..resamples {
        for d in &mut draw {
            *d = values[rng.below(values.len())];
        }
        means.push(mean(&draw));
        draw.sort_by(f64::total_cmp);
        medians.push(percentile(&draw, 0.5));
    }
    let ci = |v: Vec<f64>| {
        let v = sorted(&v);
        (percentile(&v, 0.025), percentile(&v, 0.975))
    };
    let (median, mean) = (percentile(&s, 0.5), mean(values));
    Some(Summary {
        n: values.len(),
        median,
        mean,
        p10: percentile(&s, 0.1),
        p90: percentile(&s, 0.9),
        median_ci: ci(medians),
        mean_ci: ci(means),
        wins: values.iter().filter(|&&v| v < 0.0).count(),
        losses: values.iter().filter(|&&v| v > 0.0).count(),
        worst: s[s.len() - 1],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pts(v: &[(f64, f64)]) -> Vec<RdPoint> {
        v.iter()
            .map(|&(rate, score)| RdPoint { rate, score })
            .collect()
    }

    /// Curve with ln(rate) = a + b·score, sampled at `scores`.
    fn exp_curve(a: f64, b: f64, scores: &[f64]) -> Vec<RdPoint> {
        scores
            .iter()
            .map(|&s| RdPoint {
                rate: (a + b * s).exp(),
                score: s,
            })
            .collect()
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn identical_curves_differ_by_zero() {
        let c = pts(&[(1.0, 70.0), (1.5, 80.0), (2.5, 88.0), (4.0, 93.0)]);
        let r = bd_rate(&c, &c, None, 1.0).unwrap();
        assert!(close(r.percent, 0.0));
        assert_eq!((r.lo, r.hi), (70.0, 93.0));
    }

    #[test]
    fn constant_rate_ratio_is_recovered_exactly_at_any_sampling() {
        // Test needs 0.8× the bits everywhere; sampled at different scores.
        // ln(rate) is linear in the score, so interpolation is exact.
        let anchor = exp_curve(0.0, 0.05, &[60.0, 70.0, 75.0, 85.0, 95.0]);
        let test = exp_curve(0.8f64.ln(), 0.05, &[62.0, 66.0, 81.0, 90.0, 92.0, 97.0]);
        let r = bd_rate(&test, &anchor, None, 1.0).unwrap();
        assert!(close(r.percent, -20.0), "{}", r.percent);
        assert_eq!((r.lo, r.hi), (62.0, 95.0));
        // And the other way round: +25 %.
        let r = bd_rate(&anchor, &test, None, 1.0).unwrap();
        assert!(close(r.percent, 25.0), "{}", r.percent);
    }

    #[test]
    fn integrates_a_varying_difference_over_the_overlap() {
        // Difference in ln(rate) is (s − 80)/20: over [80, 90] its mean is 0.25.
        let anchor = exp_curve(0.0, 0.1, &[70.0, 80.0, 90.0]);
        let test = pts(&[
            (7f64.exp() * (-0.5f64).exp(), 70.0),
            (8f64.exp(), 80.0),
            (9f64.exp() * 0.5f64.exp(), 90.0),
        ]);
        let r = bd_rate(&test, &anchor, Some((80.0, 100.0)), 1.0).unwrap();
        assert!(
            close(r.percent, (0.25f64.exp() - 1.0) * 100.0),
            "{}",
            r.percent
        );
        assert_eq!((r.lo, r.hi), (80.0, 90.0));
        // Over the whole range [70, 90] the mean difference is 0.
        let r = bd_rate(&test, &anchor, None, 1.0).unwrap();
        assert!(close(r.percent, 0.0));
    }

    #[test]
    fn hand_computed_piecewise_example() {
        // Anchor: ln r rises 0 → 2 over [0, 10]; its integral is 10.
        // Test: ln 0.5 + g, with g rising 0 → 0.5 over [0, 5] and 0.5 → 2 over
        // [5, 10]; ∫g = 1.25 + 6.25 = 7.5.
        let anchor = pts(&[(1.0, 0.0), (2f64.exp(), 10.0)]);
        let test = pts(&[
            (0.5, 0.0),
            (0.5 * 0.5f64.exp(), 5.0),
            (0.5 * 2f64.exp(), 10.0),
        ]);
        let mean = (10.0 * 0.5f64.ln() + 7.5 - 10.0) / 10.0;
        let r = bd_rate(&test, &anchor, None, 1.0).unwrap();
        assert!(close(r.percent, mean.exp_m1() * 100.0), "{}", r.percent);
    }

    #[test]
    fn needs_enough_overlap() {
        let a = pts(&[(1.0, 60.0), (2.0, 70.0)]);
        let b = pts(&[(1.0, 69.0), (2.0, 90.0)]);
        assert!(bd_rate(&a, &b, None, 0.5).is_some());
        assert!(bd_rate(&a, &b, None, 2.0).is_none());
        let c = pts(&[(1.0, 75.0), (2.0, 90.0)]);
        assert!(bd_rate(&a, &c, None, 0.0).is_none(), "disjoint ranges");
        // A window outside the overlap leaves nothing.
        assert!(bd_rate(&b, &c, Some((50.0, 60.0)), 0.0).is_none());
        // One point is not a curve.
        assert!(bd_rate(&a[..1], &b, None, 0.0).is_none());
    }

    #[test]
    fn frontier_keeps_only_points_that_improve_the_score() {
        let f = frontier(&pts(&[
            (3.0, 85.0),
            (1.0, 70.0),
            (2.0, 69.0), // costs more, scores lower: dominated
            (2.0, 80.0), // same rate as above, better: kept
            (4.0, 85.0), // no improvement
            (0.0, 50.0), // invalid rate
            (5.0, f64::NAN),
            (6.0, 90.0),
        ]));
        assert_eq!(
            f,
            pts(&[(1.0, 70.0), (2.0, 80.0), (3.0, 85.0), (6.0, 90.0)])
        );
    }

    #[test]
    fn non_monotone_measurements_still_give_finite_results() {
        // A quality step that increases bits but lowers the score is ignored.
        let anchor = exp_curve(0.0, 0.05, &[60.0, 70.0, 80.0, 90.0]);
        let mut test = exp_curve(0.9f64.ln(), 0.05, &[60.0, 70.0, 80.0, 90.0]);
        test.push(RdPoint {
            rate: 100.0,
            score: 65.0,
        });
        let r = bd_rate(&test, &anchor, None, 1.0).unwrap();
        assert!(close(r.percent, -10.0), "{}", r.percent);
    }

    #[test]
    fn percentiles_match_the_type_7_definition() {
        let s = [1.0, 2.0, 3.0, 4.0, 10.0];
        assert!(close(percentile(&s, 0.5), 3.0));
        assert!(close(percentile(&s, 0.1), 1.4));
        assert!(close(percentile(&s, 0.9), 7.6));
        assert!(close(percentile(&s, 0.0), 1.0));
        assert!(close(percentile(&s, 1.0), 10.0));
        assert!(close(percentile(&[1.0, 2.0], 0.5), 1.5));
        assert!(close(percentile(&[7.0], 0.3), 7.0));
    }

    #[test]
    fn summary_statistics() {
        let v = [-20.0, -10.0, -5.0, 0.0, 15.0];
        let s = summarize(&v, 2000, 1).unwrap();
        assert_eq!(s.n, 5);
        assert!(close(s.median, -5.0));
        assert!(close(s.mean, -4.0));
        assert!(close(s.p10, -16.0));
        assert!(close(s.p90, 9.0));
        assert_eq!((s.wins, s.losses), (3, 1));
        assert!(close(s.worst, 15.0));
        for (lo, hi, point) in [
            (s.median_ci.0, s.median_ci.1, s.median),
            (s.mean_ci.0, s.mean_ci.1, s.mean),
        ] {
            assert!(lo <= point && point <= hi, "{lo} {point} {hi}");
            assert!(lo >= -20.0 && hi <= 15.0);
        }
        assert!(s.mean_ci.0 < s.mean_ci.1);
        // Reproducible.
        assert_eq!(summarize(&v, 2000, 1), Some(s));
        assert!(summarize(&[], 100, 1).is_none());
    }

    #[test]
    fn bootstrap_interval_shrinks_with_more_images_and_covers_the_truth() {
        // Values spread evenly around −10: with 400 images the 95 % interval
        // of the mean must be narrow and contain −10.
        let v: Vec<f64> = (0..400).map(|i| -10.0 + f64::from(i % 21) - 10.0).collect();
        let s = summarize(&v, 2000, 7).unwrap();
        assert!(
            s.mean_ci.0 < -10.0 && -10.0 < s.mean_ci.1,
            "{:?}",
            s.mean_ci
        );
        assert!(s.mean_ci.1 - s.mean_ci.0 < 1.5, "{:?}", s.mean_ci);
        let few = summarize(&v[..20], 2000, 7).unwrap();
        assert!(few.mean_ci.1 - few.mean_ci.0 > s.mean_ci.1 - s.mean_ci.0);
        // Constant data: a degenerate interval.
        let c = summarize(&[3.0; 10], 500, 7).unwrap();
        assert_eq!((c.median_ci, c.mean_ci), ((3.0, 3.0), (3.0, 3.0)));
    }
}
