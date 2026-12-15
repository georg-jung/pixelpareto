//! Output file naming for one directory.
//!
//! The web app implements the same rules in TypeScript
//! (web/src/batch/naming.ts); both are tested against the shared vectors in
//! testdata/naming-cases.json. Rules:
//!
//! 1. Inputs are files whose extension is `.tif`, `.tiff` or `.png`
//!    (case-insensitive) and whose name does not start with `.`.
//! 2. Names are compared by a *collision key*: Unicode NFC, then full
//!    lowercase. This is conservative for case-insensitive and
//!    normalization-insensitive file systems (macOS, Windows).
//! 3. The output of `photo.tif` is `photo.jpg`. If several inputs would get
//!    the same output key (`a.tif` and `a.png`), each of them keeps its full
//!    name instead: `a.tif.jpg`, `a.png.jpg`.
//! 4. Remaining clashes (e.g. `A.tif` and `a.tif` on a case-sensitive file
//!    system) are resolved in byte order of the input names by appending
//!    ` (2)`, ` (3)`, … before `.jpg`.
//! 5. Existing files: `skip` (default) skips inputs whose output exists;
//!    `keepBoth` picks the next free ` (n)` name; `replace` overwrites the
//!    existing JPEG.
//! 6. Partial outputs are written as `.<output>.<token>-<n>.pixelpareto-partial`
//!    (see [`is_partial`]) and renamed when complete; such leftovers are
//!    ignored as inputs/outputs, and only names of exactly this shape are
//!    ever cleaned up.
//!
//! The plan depends only on the input set and the existing names, so an
//! interrupted batch re-plans to the same names.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

/// Suffix of temporary files written while a JPEG is incomplete.
pub const PARTIAL_SUFFIX: &str = ".pixelpareto-partial";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ExistingPolicy {
    #[default]
    Skip,
    KeepBoth,
    Replace,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "action")]
pub enum Planned {
    /// Write `output` (a new file).
    Write { input: String, output: String },
    /// Overwrite the existing JPEG `output`.
    Replace { input: String, output: String },
    /// Do nothing: `output` already exists.
    Skip { input: String, output: String },
}

impl Planned {
    pub fn input(&self) -> &str {
        match self {
            Planned::Write { input, .. }
            | Planned::Replace { input, .. }
            | Planned::Skip { input, .. } => input,
        }
    }
    pub fn output(&self) -> &str {
        match self {
            Planned::Write { output, .. }
            | Planned::Replace { output, .. }
            | Planned::Skip { output, .. } => output,
        }
    }
}

/// Collision key: NFC + full Unicode lowercase.
pub fn key(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

/// Is this file name a convertible input?
pub fn is_input(name: &str) -> bool {
    if name.starts_with('.') {
        return false;
    }
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty() && matches!(ext.to_ascii_lowercase().as_str(), "tif" | "tiff" | "png")
}

/// Is this one of our partial-output files?
///
/// Only the exact shape our writers create counts, because stale partials
/// are deleted: `.<output>.<token>-<n>.pixelpareto-partial`, where
/// `<output>` is a JPEG name (non-empty stem, not starting with `.`, ending
/// in `.jpg` in any case), `<token>` 1–32 ASCII letters or digits (process
/// id or random token) and `<n>` 1–20 digits. Shared vectors:
/// testdata/partial-cases.json. Anything else is left alone, including the
/// CLI's `--report` temporary file and partials of pre-release builds.
pub fn is_partial(name: &str) -> bool {
    let Some(rest) = name
        .strip_prefix('.')
        .and_then(|r| r.strip_suffix(PARTIAL_SUFFIX))
    else {
        return false;
    };
    let Some((output, writer)) = rest.rsplit_once('.') else {
        return false;
    };
    let Some((token, n)) = writer.rsplit_once('-') else {
        return false;
    };
    let jpg = output.len() > 4
        && output
            .get(output.len() - 4..)
            .is_some_and(|e| e.eq_ignore_ascii_case(".jpg"));
    jpg && !output.starts_with('.')
        && (1..=32).contains(&token.len())
        && token.bytes().all(|b| b.is_ascii_alphanumeric())
        && (1..=20).contains(&n.len())
        && n.bytes().all(|b| b.is_ascii_digit())
}

/// Name of the temporary file for an output, written by the writer
/// identified by `token` (process id or random token) as its `n`-th file.
pub fn partial_name(output: &str, token: &str, n: u64) -> String {
    format!(".{output}.{token}-{n}{PARTIAL_SUFFIX}")
}

fn stem(name: &str) -> &str {
    name.rsplit_once('.').map_or(name, |(s, _)| s)
}

fn numbered(base_stem: &str, n: u32) -> String {
    format!("{base_stem} ({n}).jpg")
}

/// Plan outputs for the files of one directory.
///
/// `names` are *all* entry names in the directory (inputs, existing JPEGs,
/// anything else). Returns one entry per input, sorted by input name.
pub fn plan(names: &[String], policy: ExistingPolicy) -> Vec<Planned> {
    plan_with_dirs(names, &[], policy)
}

/// [`plan`] where `dirs` are subdirectory names: they occupy an output name
/// but can never be skipped or replaced, so a clash always takes the next
/// free number.
pub fn plan_with_dirs(names: &[String], dirs: &[String], policy: ExistingPolicy) -> Vec<Planned> {
    let dir_keys: HashSet<String> = dirs.iter().map(|d| key(d)).collect();
    let mut inputs: Vec<&String> = names.iter().filter(|n| is_input(n)).collect();
    inputs.sort();
    inputs.dedup();
    // Existing entries by key, keeping the actual name (first in byte order).
    let mut existing: BTreeMap<String, String> = BTreeMap::new();
    let mut sorted_names: Vec<&String> = names.iter().filter(|n| !is_partial(n)).collect();
    sorted_names.sort();
    for n in sorted_names {
        existing.entry(key(n)).or_insert_with(|| n.clone());
    }

    // Rule 3: inputs sharing a base output key keep their full name.
    let mut base_count: BTreeMap<String, usize> = BTreeMap::new();
    for i in &inputs {
        *base_count
            .entry(key(&format!("{}.jpg", stem(i))))
            .or_default() += 1;
    }

    let mut claimed: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(inputs.len());
    for input in inputs {
        let base = format!("{}.jpg", stem(input));
        let desired_stem = if base_count[&key(&base)] > 1 {
            input.clone()
        } else {
            stem(input).to_string()
        };

        // Rule 4: deterministic numbering among this batch's own outputs.
        let mut candidate = format!("{desired_stem}.jpg");
        let mut n = 2;
        while claimed.contains(&key(&candidate)) || dir_keys.contains(&key(&candidate)) {
            candidate = numbered(&desired_stem, n);
            n += 1;
        }

        // Rule 5: existing files.
        // Skip/Replace name the existing file itself (its actual spelling).
        let planned = match existing.get(&key(&candidate)) {
            None => Planned::Write {
                input: input.clone(),
                output: candidate,
            },
            Some(actual) => match policy {
                ExistingPolicy::Skip => Planned::Skip {
                    input: input.clone(),
                    output: actual.clone(),
                },
                ExistingPolicy::Replace => Planned::Replace {
                    input: input.clone(),
                    output: actual.clone(),
                },
                ExistingPolicy::KeepBoth => {
                    while existing.contains_key(&key(&candidate))
                        || claimed.contains(&key(&candidate))
                        || dir_keys.contains(&key(&candidate))
                    {
                        candidate = numbered(&desired_stem, n);
                        n += 1;
                    }
                    Planned::Write {
                        input: input.clone(),
                        output: candidate,
                    }
                }
            },
        };
        claimed.insert(key(planned.output()));
        out.push(planned);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        name: String,
        files: Vec<String>,
        #[serde(default)]
        dirs: Vec<String>,
        policy: ExistingPolicy,
        expected: Vec<Planned>,
    }

    #[test]
    fn shared_vectors() {
        let json = include_str!("../../../testdata/naming-cases.json");
        let cases: Vec<Case> = serde_json::from_str(json).unwrap();
        assert!(cases.len() >= 10);
        for c in cases {
            assert_eq!(
                plan_with_dirs(&c.files, &c.dirs, c.policy),
                c.expected,
                "case: {}",
                c.name
            );
        }
    }

    #[derive(Deserialize)]
    struct PartialCase {
        name: String,
        partial: bool,
        why: String,
    }

    #[test]
    fn shared_partial_vectors() {
        let json = include_str!("../../../testdata/partial-cases.json");
        let cases: Vec<PartialCase> = serde_json::from_str(json).unwrap();
        assert!(cases.len() >= 10);
        for c in cases {
            assert_eq!(is_partial(&c.name), c.partial, "{}: {}", c.name, c.why);
        }
    }

    #[test]
    fn outputs_never_collide_with_each_other_or_inputs() {
        let names: Vec<String> = [
            "a.tif",
            "A.TIF",
            "a.png",
            "a.tiff",
            "a.jpg",
            "a (2).jpg",
            "a.tif.jpg",
            "b.tif",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        for policy in [
            ExistingPolicy::Skip,
            ExistingPolicy::KeepBoth,
            ExistingPolicy::Replace,
        ] {
            let p = plan(&names, policy);
            let writes: Vec<&str> = p
                .iter()
                .filter(|x| !matches!(x, Planned::Skip { .. }))
                .map(|x| x.output())
                .collect();
            let keys: HashSet<String> = writes.iter().map(|w| key(w)).collect();
            assert_eq!(keys.len(), writes.len(), "{policy:?}: {p:?}");
            for w in &writes {
                assert!(w.ends_with(".jpg"));
                assert!(!names.iter().any(|n| is_input(n) && key(n) == key(w)));
            }
            if policy == ExistingPolicy::KeepBoth {
                // Never an existing name.
                assert!(
                    writes
                        .iter()
                        .all(|w| !names.iter().any(|n| key(n) == key(w))),
                    "{p:?}"
                );
            }
        }
    }

    #[test]
    fn keys_fold_case_and_normalization() {
        // "é" precomposed vs. decomposed.
        assert_eq!(key("Caf\u{e9}.TIF"), key("Cafe\u{301}.tif"));
        assert_eq!(key("STRASSE.tif"), key("strasse.tif"));
    }

    #[test]
    fn input_detection() {
        assert!(is_input("x.tif") && is_input("x.TIFF") && is_input("x.png"));
        assert!(!is_input(".x.tif") && !is_input("x.jpg") && !is_input("tif") && !is_input(".tif"));
        assert!(!is_input(&partial_name("x.jpg", "1", 0)));
        assert!(is_partial(&partial_name("x.jpg", "1", 0)));
    }
}
