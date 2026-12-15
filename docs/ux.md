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
description (e.g. "Q88 · 4:4:4 · Fast"; active hidden settings such as the
quality check are named in a separate line) instead of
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
  Settings that match no preset add a fourth, selected entry *Custom* with
  a short description ("Q88 · 4:4:4 · Fast"; the defaults before presets
  show as "Q90 · 4:4:4"); choosing a preset replaces it. Each radio is named by the preset alone; size and purpose
  are its description.
- **Photo information**: "Include GPS location" (off by default). Other
  metadata follows the current settings. The photo-information preset is
  detected with GPS ignored: Photography and Personal library need no
  note; Minimal says "Photo information: Minimal" and anything else
  "Custom photo information" (both pointing to Photographer). With GPS on and EXIF off (which carries the
  coordinates), a hint says so here and in Expert; nothing changes by
  itself.
- **Output** line: "Full resolution · next to the originals · existing
  JPEGs: Skip" (the policy and subfolder controls live in Photographer).
- **Compare quality on one of your photos…** (opens the existing comparison
  view; enabled once a folder with images is open). The comparison has
  three preset buttons (Smaller files / Balanced / Higher quality) to flip
  between the presets on that photo; "Apply to batch" takes the choice.
- Customize settings → Photographer (focus moves to its level radio).
- Messages that point to the existing-JPEGs choice say "under Photographer
  → Existing JPEGs" while the level is Simple.

Hidden settings that slow things down or change results (quality check,
target mode) are mentioned in one line with a way to turn them off
(Photographer, which does not show them either, does the same). Color is
not a control here, so the output line says "converted to sRGB" when that
is on.

## Photographer

Four questions, plus files and the Compare button:

1. **How much detail?** A slider with six stops: Smallest, Smaller files,
   Balanced, High, Higher quality, Maximum. Each stop is a quality with
   automatic chroma (tooltip shows "Quality 87 · 4:4:4");
   stops at and above Balanced resolve to 4:4:4. Smaller files, Balanced
   and Higher quality are the three presets (Q78, Q87, Q95) and carry their
   names; the others are
   Smallest Q70, High Q90 and Maximum Q98. Only the ends and Balanced are
   labelled; the hint names the current stop. Settings on no stop show
   "Custom (Q88 · 4:2:2)" with a hollow thumb resting on the nearest stop;
   moving the slider, or clicking it / pressing Enter or Space on the
   resting stop, chooses a stop (and turns target mode off, like a preset).
   The typical size is shown only with Optimized speed and standard
   progressive (how it was measured). A right-click chooses nothing.
2. **Speed**: *Fast* (effort fast) or *Optimized* (effort balanced, the
   default). Progressive scan search is Expert-only: it saved < 0.6 % for
   ~2.5× the encode time. Settings with scan search (or baseline) show the
   speed as Custom ("Custom (Optimized · scan search, set under Expert)")
   and are left alone; choosing Fast or Optimized sets
   standard progressive. Speed does not re-calibrate quality; the help text
   says that Fast gives slightly lower quality at the same stop (Fast Q87
   scores like Optimized Q85, at +2.6 % bytes, ~2.5× faster in WASM).
3. **Color**: *Keep original colors* (preserve, embed profile) or *Convert
   to sRGB*.
4. **Photo information**: *Photography* (the defaults: ICC, EXIF, XMP,
   IPTC, print resolution, creator and copyright on; serial numbers and
   edit history off), *Personal library* (Photography + serial numbers;
   choosing it also turns GPS on), *Minimal* (ICC profile and creator and
   copyright only: no capture data, camera or exposure; many photographers
   keep those private but want their copyright in the file), or *Custom*
   (shown when the switches match none; edit them in Expert). Below the
   choice, the same "Include GPS location" switch as in Simple (with the
   EXIF hint); the preset is detected with GPS ignored, and choosing
   Photography or Minimal turns GPS off. Creator and
   copyright is its own switch across EXIF, XMP and IPTC
   (docs/metadata.md), so Minimal can keep it with those three off. A
   strict allowlist mode for public sharing is a later step.
Files: existing JPEGs (Skip / Keep both / Replace), include subfolders
(the same controls as in Expert, moved between the two levels).

## Expert

Everything that exists today: numeric quality, chroma, progressive mode,
effort, AQ note, target SSIMULACRA2, measurement, all metadata switches
(including "Creator and copyright", with the hint that it is kept even with
EXIF, XMP or IPTC off and removed from all of them when off), color and
ICC, workers, existing-JPEG policy, subfolders. The preset tiles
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

From the preset benchmark on 12 real 24 MP exports (docs/benchmarks.md,
"Presets"), all with balanced effort and standard progressive mode; median
SSIMULACRA2 and typical JPEG size:

| Preset | Settings | SSIMULACRA2 | Size |
|---|---|---:|---:|
| Smaller files | Q78 (auto → 4:2:0) | 76.6 | ≈2.4 MB |
| Balanced (default) | Q87 (auto → 4:4:4) | 82.3 | ≈3.8 MB |
| Higher quality | Q95 (auto → 4:4:4) | 87.4 | ≈6.8 MB |

Balanced effort stays the default: at 24 MP 4:4:4 it needs only 1–3 % fewer
bytes than Fast for the same score (zenjpeg's legacy trellis above its size
cap; 4–6 % on small images), but it is the product's differentiator and
Fast is one click away. 4:2:0 is the more efficient choice below
SSIMULACRA2 ≈ 81.5, hence Smaller files uses it; going from Q84 4:2:0 to
Q85 4:4:4 buys +2.7 SSIMULACRA2 for +24 % bytes. Measurement stays off in
every preset. Chroma is stored as `auto` in every preset; its rule gives
the subsampling above. The values live in one table in
`web/src/settings/presets.ts` (Balanced's are the defaults in model.ts);
`Settings::default()` in the core equals Balanced
(testdata/default-settings.json).

## Migration

Stored preferences move from version 1 to 2 (same localStorage key):

- `settings` are kept exactly (no re-encoding difference after an update),
  except the new `copyright` switch, which version 1 lacked: it is set to
  `exif || xmp || iptc` of the stored metadata, so creator and copyright
  stay wherever any container kept them. That is approximately what was
  written before: with only some containers on, creator and copyright now
  also appear in the others (e.g. EXIF on, XMP off writes an XMP packet
  with just `dc:creator`/`dc:rights`). Creator contact information
  (IPTC 2:118 Contact, `Iptc4xmpCore:CreatorContactInfo`) belongs to the
  category too, so it can likewise appear in a container that was off.
- `level`: absent before. A user whose stored encoder settings match a
  new preset, or are exactly the old defaults (quality 90, chroma auto,
  standard progressive, balanced effort, AQ on), with color preserved,
  default metadata, measurement off and no target starts in Simple; the
  old defaults show there as "Custom · Q90 · 4:4:4". Fields missing from a version-1 document take those old
  defaults. A newer version is read field by field. Anyone else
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
