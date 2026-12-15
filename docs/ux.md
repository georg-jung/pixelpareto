# UX: three levels over one settings model

Goal: a photographer configures PixelPareto once, in seconds, and then just
drops folders. The full technical controls stay available for those who
want them. The visual identity (layout, typography, cyan accent, Pareto
mark) stays as it is.

## One model, three views

`Settings` (the JSON contract with the WASM worker) stays the single
canonical model; nothing about encoding is stored per level. A new UI
preference `level` (`'simple' | 'photographer' | 'expert'`) only decides
which controls and result details are shown.

**Rule: switching levels never changes settings.** A simpler level that
cannot express the current settings shows them as **Custom** with a short
description (e.g. "Q88 · 4:4:4 · Fast · quality check on") instead of
snapping them to a preset. Only an explicit choice (a preset, a slider
position, Reset) changes settings.

The level control sits at the top of the settings sidebar as a small
three-way switch: **Simple · Photographer · Expert**. Simple also ends with a
"Customize settings" link that switches to Photographer. "Reset to
defaults" resets settings and preferences but keeps the level.

## Simple

Shows only:

- **JPEG quality**: three presets as a radio list with a one-line purpose
  and a typical size per 24 MP photo (from docs/benchmarks.md, static text):
  *Smaller files*, *Balanced* (default, "Recommended"), *Higher quality*.
- **Photo information**: "Include GPS location" (off by default). Other
  metadata follows the current settings; a non-default combination shows
  "Custom photo information".
- **Output** line: "Full resolution · next to the originals · existing
  JPEGs: Skip" (the policy and subfolder controls live in Photographer).
- **Compare quality on one of your photos…** (opens the existing comparison
  view; enabled once a folder with images is open). The comparison has
  three preset buttons (Smaller files / Balanced / Higher quality) to flip
  between the presets on that photo; "Apply to batch" takes the choice.
- Customize settings → Photographer.

Hidden settings that slow things down or change results (quality check,
target mode) are mentioned in one line with a way to turn them off
(Photographer, which does not show them either, does the same).

## Photographer

Four questions, plus files:

1. **How much detail?** A slider with six labelled stops: Smallest,
   Compact, Balanced, High, Very high, Maximum. Each stop is a quality and
   chroma pair (tooltip shows "Quality 86 · 4:4:4"). Stops at and above
   Balanced use 4:4:4. Compact and Balanced are the Smaller files and
   Balanced presets; the others are Q70 4:2:0, Q90, Q95 and Q98 (4:4:4).
   Settings on no stop show "Custom (Q88 · 4:4:4)" with the slider resting
   on the nearest stop; moving it chooses a stop (and turns target mode
   off, like a preset).
2. **Speed**: *Fast* (effort fast), *Optimized* (effort balanced, the
   default), *Maximum compression* (balanced + progressive scan search;
   about 1 % smaller, several times slower). Speed does not re-calibrate
   quality; the help text says that Fast gives slightly lower quality at
   the same stop.
3. **Color**: *Keep original colors* (preserve, embed profile) or *Convert
   to sRGB*.
4. **Photo information**: *Photography* (current defaults: capture data,
   camera, lens, copyright, keywords; no GPS, serials, edit history),
   *Personal library* (Photography + GPS location), *Minimal* (color profile
   and capture data only: ICC and EXIF switches on, all others off), or
   *Custom* (shown when the switches match none; edit them in Expert). A strict allowlist mode for public sharing is a
   later step.
5. **Files**: existing JPEGs (Skip / Keep both / Replace), include
   subfolders.

Plus the Compare button.

## Expert

Everything that exists today: numeric quality, chroma, progressive mode,
effort, AQ note, target SSIMULACRA2, measurement, all metadata switches,
color and ICC, workers, existing-JPEG policy, subfolders. The preset tiles
become the same three presets as in Simple.

## Results by level

- **Simple / Photographer**: "✓ 40 photos converted", then "120 MB total ·
  3.0 MB per photo · 6m 23s" and "Full resolution. Originals untouched."
  No source-vs-JPEG percentage (it mostly measures TIFF vs JPEG). Scores
  appear only if measurement was on.
- **Expert**: today's summary.
- File table columns: Simple: status, file, JPEG size, warnings.
  Photographer: + time. Expert: all columns. Scores appear at every level
  when measurement was on. Dimensions and color stay in the row details
  (every level): as extra columns they crowded out the file name. Hidden by
  a level attribute on the table (CSS), not by rebuilding it.

## Presets

Hypotheses to be validated with the benchmark (docs/benchmarks.md,
"Presets"): Smaller ≈ Q78 4:2:0, Balanced ≈ Q85–87 4:4:4, Higher quality ≈
Q90–93 4:4:4. Effort and progressive mode per preset follow the data;
balanced effort is the product's differentiator against jpegli, so the
default does not switch to Fast without evidence. Measurement stays off in
every preset.

Until the benchmark is in, the app uses provisional values, all with
balanced effort and standard progressive mode: Smaller files Q78 4:2:0
(≈1.8 MB), Balanced Q86 4:4:4 (≈3 MB), Higher quality Q92 4:4:4 (≈4.5 MB).
They live in one table in `web/src/settings/presets.ts`.

## Migration

Stored preferences move from version 1 to 2 (same localStorage key):

- `settings` are kept exactly (no re-encoding difference after an update).
- `level`: absent before. A user with stored settings that match a new
  preset and default metadata/measurement starts in Simple; anyone else
  starts in Expert, where their choices are visible. New users start in
  Simple.
- The old preset ids (Balanced Q90 Auto, High Fidelity, Fine Detail,
  Compact) are not stored, so nothing else migrates. Settings that equal
  an old preset are kept as they are; if they match a new preset by
  effective values (chroma `auto` resolved), they show as that preset.

## Not now

Interactive Pareto frontier, automatic quality calibration across speeds,
per-folder size estimates from test encodes, thumbnails in the file table,
strict metadata allowlist for public sharing.
