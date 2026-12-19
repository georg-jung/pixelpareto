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
description (e.g. "Q88 · 4:4:4 · Fast"; active hidden settings such as
fidelity measurement are named in a separate line) instead of
snapping them to a preset. Only an explicit choice (a preset, a slider
position, Reset) changes settings.

The level control sits at the top of the settings sidebar as a small
three-way switch: **Simple · Photographer · Expert**. Simple also ends with a
"Customize settings" link that switches to Photographer. "Reset to
defaults" resets settings and preferences (forgetting *Your sweet spot*)
but keeps the level.

## Simple

Shows only:

- **JPEG quality**: three presets as a radio list with a one-line purpose
  and a typical size per 24 MP photo, plus "N % smaller/larger than
  Balanced" next to the size of the other two (sizes from the one table in
  presets.ts, see Presets): *Smaller files* ("For sharing and the web."),
  *Balanced* (default, "Recommended"; "Hard to tell from the original. For
  everyday use."), *Extra detail* ("For very close inspection and fine
  textures.").
  Settings that match no preset add a fourth, selected entry *Custom* with
  a short description ("Q88 · 4:4:4 · Fast"; the defaults before presets
  show as "Q90 · 4:4:4"); choosing a preset replaces it. Each radio is named
  by the preset alone; "Recommended" (Balanced), size, comparison and
  purpose are its description. Size and comparison share a line, the
  comparison in parentheses ("≈2.4 MB (38 % smaller than Balanced)"); it
  wraps only as a whole.
  After "Find your sweet spot" (below) remembered a stop that is not one of
  the presets, a further choice *Your sweet spot* appears in order of size,
  with its size line and "Based on your visual preference on 4 photos."
  ("on one photo"; the count is `prefs.sweetSpotPhotos`); like a
  preset, choosing it applies the stop (quality, chroma auto, target off)
  at Optimized speed (balanced effort, standard progressive), and only
  settings on that stop at that speed select it instead of Custom. A
  remembered stop that equals a preset adds a "Your sweet spot" tag to
  that preset instead (after "Recommended" on Balanced).
  Directly under the presets: **Find your sweet spot…** (see "Comparing on
  your own photos"). Simple's sidebar has only this guided comparison.
- **Photo information**: "Include GPS location" (off by default). Other
  metadata follows the current settings. The photo-information preset is
  detected with GPS ignored: Photography needs no note; Personal library
  says what it keeps beyond it ("Photo information: Personal library, which
  keeps camera serial numbers and names of people"), Minimal says "Photo
  information: Minimal" and anything else "Custom photo information" (all
  pointing to Photographer), so Simple never hides private data it writes. With GPS on and EXIF off (which carries the
  coordinates), a hint says so here and in Expert; nothing changes by
  itself.
- **Output** line: "Full resolution · next to the originals · existing
  JPEGs: Skip" (the policy and subfolder controls live in Photographer),
  then Customize settings → Photographer (focus moves to its level radio
  without scrolling the page, which scrolls only if the radio is out of
  view; usable during a batch, like the level switch).
- Messages that point to the existing-JPEGs choice say "under Photographer
  → Existing JPEGs" while the level is Simple.

Hidden settings that slow things down or change results (Measure fidelity,
target mode) are mentioned in one line with a way to turn them off
(Photographer, which does not show them either, does the same). Color is
not a control here, so the output line says "converted to sRGB" when that
is on.

## Photographer

Four questions, plus files:

1. **File size & detail**: a slider with seven equally spaced stops, each
   a quality with automatic chroma: Minimum Q70, Smaller files Q78, Q82,
   Balanced Q87, Q90, Extra detail Q95, Maximum Q98 (4:2:0 up to Q82,
   4:4:4 from Balanced up). Balanced sits exactly in the middle. The track
   is plain (no filled part: it is a scale, not progress) with a tick per
   stop; only the three presets are labelled, with the names of Simple. The
   section heading names the slider (a heading, not a label: clicking a
   label would click the slider). The hint under it has four lines: the
   stop ("Balanced (recommended)"; unnamed stops "Between Smaller files and
   Balanced" / "Between Balanced and Extra detail"), "≈2.4 MB per 24 MP
   photo", "38 % smaller than Balanced" (none on Balanced itself), and the
   preset's purpose on the three named stops. Quality and chroma appear
   only in the tooltip and the slider's value text ("Balanced
   (recommended), quality 87, 4:4:4, about 3.8 MB per 24 MP photo"; on the
   other stops followed by the comparison), not in the visible text. The
   slider's description is only what the value text lacks: the purpose on
   the three presets, nothing on unnamed stops, the whole hint when Custom.
   Settings on no stop show
   "Custom (see Expert)" with a hollow thumb resting on the nearest stop
   (the description, e.g. "Custom (Q88 · 4:2:2)", in tooltip and value
   text); moving the slider, or clicking it / pressing Enter or Space on
   the resting stop, chooses a stop (and turns target mode off, like a
   preset). The size and comparison are shown only with Optimized speed and
   standard progressive (how they were measured). A right-click chooses
   nothing. Under the hint, the comparison entry: **Find your sweet
   spot…** and the quiet link **Compare side by side…**.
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
   IPTC, print resolution, creator and copyright on; serial numbers, edit
   history and people off), *Personal library* (Photography + serial
   numbers and people), *Minimal* (ICC profile and creator and
   copyright only: no capture data, camera or exposure; many photographers
   keep those private but want their copyright in the file), or *Custom*
   (shown when the switches match none; edit them in Expert). Below the
   choice, the same "Include GPS location" switch as in Simple (with the
   EXIF hint); the preset is detected with GPS ignored. **Only that switch
   turns GPS on**: choosing Photography or Minimal turns it off, Personal
   library leaves it as it is. Creator and
   copyright is its own switch across EXIF, XMP and IPTC
   (docs/metadata.md), so Minimal can keep it with those three off. A
   strict allowlist mode for public sharing is a later step.
Files: existing JPEGs (Skip / Keep both / Replace), include subfolders
(the same controls as in Expert, moved between the two levels).

## Comparing on your own photos

Choosing a quality is the one decision every user makes, so the way to
decide it on one's own photos sits with the quality choice at every level,
not under all the settings:

- **One entry.** Under the quality choice: the button **Find your sweet
  spot…** (the guided, blind comparison) and, in Photographer and Expert,
  the quiet link **Compare side by side…** (the manual comparison view):
  one primary action, not two competing buttons. Simple has only the
  first. The entry is visible without scrolling at 1280×800 when a folder
  is open (an e2e check). The manual comparison is also in each file's
  details ("Compare original and JPEG…"); the plan no longer has a button
  of its own.
- **Unavailable, with the reason.** Until a folder with photos is open, the
  line under the entry says "Open a folder to compare on your own photos."
  ("Not available while a batch runs.", "Reading the folder…", "No photos
  to compare in this folder.", "This browser cannot run PixelPareto.", "The
  encoder could not be started." in the
  other cases); once it can start, the same line says "Two blind A/B rounds
  on one of your photos." The buttons stay focusable (`aria-disabled`, and
  do nothing on click, Enter or Space) and are described by that line, so
  keyboard and screen-reader users hear the reason (*Compare side by side…*
  only while the line gives a reason: the available text is about the
  blind rounds); the line never disappears, so nothing moves when they become
  available. They are not settings: the batch lock leaves them to their
  own rule.
- **The invitation.** When a folder is opened (the plan), a calm card under
  Start: "**Not sure which quality?** Find your sweet spot on one of these
  photos. It takes about two minutes." with *Find your sweet spot…* and
  *No thanks*. Start keeps the focus and is never delayed; the card is not
  shown while a batch runs or afterwards, and its *Find your sweet spot…*
  is `aria-disabled` while the folder is read again. *No thanks* hides it for good
  (`prefs.inviteDismissed`, a boolean; Reset keeps it, like the level) and
  moves focus to Start; once a sweet spot is remembered it is not shown
  either.
- **One entry for the calibration.** "Find your sweet spot…" names the
  goal, not the method, and is the single entry (one callback in the
  panel): the calibration over several photos (below) is offered inside
  the dialog after each photo, not as another button. Ordinary conversion
  needs none of it, and one photo is enough to get a result.

## Layout and scrolling

One page scroll. The settings sidebar never scrolls on its own: it is
sticky (16 px from the top) only while it fits the viewport with 16 px to
spare, and otherwise scrolls with the page (`app.ts` measures it with a
ResizeObserver and on window resize and toggles `.is-sticky`; a pure-CSS
sticky element taller than the viewport would hide its own end). Wheel and
trackpad over it therefore always scroll the page, and no sticky element
covers focused controls. When it comes loose (e.g. a level switch from
Simple to Photographer, or Expert's encoder details opened), the page is
scrolled by as much as the sidebar moved, so it stays where it was on
screen and the control just used stays under the pointer, with or without
focus (Safari and Firefox on macOS do not focus buttons and radios on
click). Below 900 px it follows the main column.

With a folder open, Simple usually sticks from about 1440×900 up;
Expert never does.

Only two things scroll on their own, by design: the virtualized file list
(a fixed-height window over thousands of rows) and the comparison dialogs
(fixed to the viewport; their side panel scrolls). An e2e check
(`@layout one page scroll`) asserts this, and the sticky rule, at
1280×800, 1440×900, 1920×1080, 2560×1440, 1024×768 and 390×844, in the
empty, ready, running (paused) and finished states.

## Find your sweet spot

"The smallest JPEG you'd be happy to keep." A blind A/B test per photo,
optionally over up to five photos of the open folder (a personal
calibration, see "Calibration" below), in a dialog with the comparison's
viewer: Fit/100%/200%, drag and arrow keys to pan. It opens on the first
photo of the spread (below; in folders of up to five photos, the first
planned photo), with a photo list to switch; switching restarts only that
photo's rounds.

- **Rounds.** Round 1 shows Q82 and Balanced (Q87) as A and B in random
  order. "Prefer A", "No visible difference" or "Prefer B". Preferring
  Balanced leads to round 2 with Balanced and Extra detail (Q95); anything
  else to Smaller files (Q78) and Q82, again in random order. Round 2's
  result is the larger stop only if it was preferred, otherwise the smaller.
  Each candidate is encoded exactly as a batch would after choosing it:
  the panel's settings (speed, progressive mode, color, photo information)
  with the stop's quality and chroma auto, target mode and measurement off.
  What is compared is what "Use my sweet spot" then writes.
- **Blind.** During the rounds nothing shows quality, chroma, sizes or
  scores; the side panel shows "Round N of 2", what to do ("Start at the
  size you normally view your photos. Switch between A and B. If you're
  unsure, zoom in on faces, textures or fine details.") and the three
  answers. Each round starts at Fit; A and B keep the same zoom and
  position.
- **Both seen.** The answers stay disabled until both encodes are ready and
  B has been shown once in this round (A shows first). The status line
  (polite) says so when the pair is ready: "Round 1: A and B are ready.
  Showing A; you can answer once you have seen both." During the round it
  follows each flip ("Round 1: showing A."), and the first flip to B adds
  "You can answer now."; at the reveal flips are announced by the stage's
  own line ("Showing B"). While encoding it says "Preparing A and B for
  round 1…", with "at your speed setting" when the speed is not the
  default (Optimized).
- **Flipping.** A "Show" radio group (A, B) in the toolbar; keys A and B
  anywhere in the dialog (not in the photo list), Space switches on the
  stage and the dialog's background (controls, links and the folded
  answers keep their own Space). The tag on the stage says A or B.
  Documented in the hint under the stage and in the side panel. When the
  answer (or Redo this photo, Try again) that had focus is disabled or
  hidden, focus moves to the stage, so the keys keep working.
- **Reveal.** After each photo, under "Your sweet spot": the recommended
  stop over all finished photos ("Extra detail · Quality 95"; unnamed
  stops "Q82 · Between Smaller files and Balanced"); on how many photos it
  is enough, with the running calibration ("Enough on this photo (1 of up
  to 5).", "Enough on both photos (2 of up to 5).", "Enough on all 4
  photos (4 of up to 5).", "Enough on 4 of 5 photos; on one you preferred
  Balanced."; "(2 of 2)" when the folder has no more photos, no count in a
  folder of one); one size line, measured on the tested photos first, then
  the typical size where it was measured (speed and progressive mode as in
  the benchmark): "≈27 % smaller than Balanced on your photos · ≈2.6 MB
  per 24 MP photo"; an estimate only when the plan converts more photos
  than were tested ("For the 152 photos to convert: ≈106 MB instead of
  ≈152 MB (estimate)."; photos the batch skips are not counted); where it
  is saved ("Saved as “Your sweet spot”: Simple offers it next to the
  presets." or, for a preset, "Saved as “Your sweet spot”: Simple marks
  Balanced with it."). This photo's rounds are folded in "How you answered
  on this photo": which side was which with this photo's JPEG sizes and
  the answer ("Round 1: A was Balanced (412 KB), B was Q82 (350 KB). You
  preferred A.") and, from the second photo on, "On this photo alone:
  Q82.". Until three photos are done, and only in folders of three or
  more, one line: "3 to 5 different photos make it reliable: portraits,
  foliage, night scenes, fine detail." Buttons: "Next photo" (primary,
  while fewer than five photos are done and the folder has another), "Use
  my sweet spot" (primary once there is no next photo; the slider's
  applyStop for the recommendation: quality and chroma auto, target mode
  off; speed and everything else stay), "Redo this photo" (drops this
  photo's result and starts its rounds again, remembering the other
  finished photos' recommendation; a new calibration is closing and
  reopening the dialog), "Close". Each reveal is announced once in the
  status line ("Your sweet spot: Q82. Enough on both photos (2 of up to
  5)."), which is visually hidden at the reveal, and focus moves to its
  heading; "Next photo", like "Redo this photo", hides with the reveal and
  focus moves to the stage.
- **Calibration.** "Next photo" picks a spread over the folder by the
  plan's order: of five evenly spaced slots (the middles of five equal
  parts), the one whose nearest photo used so far is farthest away; a slot
  next to a photo the user chose counts as covered. The photo list still
  switches to any photo; finished photos stay in the calibration (doing
  one again replaces its result); with five done, only those five can be
  chosen until "Redo this photo" frees a place. The recommendation is the
  largest result (a stop enough on every photo) up to four photos; at five
  photos one exception is allowed, so it is the second largest. Sizes on
  the tested photos are the JPEGs encoded in their rounds; a stop not
  encoded for a photo is estimated from its Balanced size (always encoded
  in round 1) by the ratio of the typical sizes. The estimate for the
  photos to convert is the mean per tested photo times their number.
- **Your sweet spot.** Each finished photo remembers the recommendation's
  quality and how many photos it rests on in the stored preferences
  (`prefs.sweetSpot`, `prefs.sweetSpotPhotos`, 1–5; nothing else, no file
  names); a new comparison overwrites them, "Reset to defaults" forgets
  both. Simple
  offers it as described above (where Simple selects it, the plan's
  settings line names it too; that line names a preset or Custom by
  Simple's rule at every level, so a stop at another speed, e.g. Balanced
  at Fast, reads "Custom · Q87 · …" there although Photographer and Expert
  check the stop); in Photographer the hint's name line and
  the slider's value text say "Your sweet spot · Q82" (or "· Balanced")
  on that stop. Photographer and Expert mark its stop with a small accent
  square (the tick under the slider, the shortcut) explained by one line,
  "Your sweet spot: Q82", which is also the shortcut's description.
- Available at every level (see "Comparing on your own photos").

## Expert

Everything that exists today: numeric quality, chroma, progressive mode,
effort, AQ note, target SSIMULACRA2, "Measure fidelity (SSIMULACRA2 &
PSNR)", all metadata switches
(including "Creator and copyright", with the hint that it is kept even with
EXIF, XMP or IPTC off and removed from all of them when off), color and
ICC, workers, existing-JPEG policy, subfolders.

Quality is one section: above the continuous slider and number, compact
shortcuts to all seven detail stops in one segmented row (radios named
like Photographer's scale: "Q70", "Smaller files", "Q82", "Balanced",
"Q90", "Extra detail", "Q98"; in the 348 px sidebar (901–1180 px) and
below 420 px viewport width the row wraps into two rows of four and
three in the same order, so no label is clipped or broken whatever the
system font (e2e checks at 1024, 360 and 320 px); quality and chroma in
the tooltip). Choosing one is Photographer's `applyStop`:
quality and automatic chroma, target mode off; effort, progressive mode
and everything else stay. One is checked only while the settings are on
that stop (quality and effective chroma, target off), whatever the speed;
otherwise none is (no separate "Custom" tag: the number says what is
set). The remembered sweet spot is marked (the accent square, with a
thin ring in the background color so it shows on the checked face too
and stays apart from the focus ring). They replace the three preset
tiles, which set effort and progressive mode too and so disagreed with
the slider about what "Balanced" means; Simple's presets still choose
Optimized speed, because Simple has no speed control.
Under the quality hint, the comparison entry as in Photographer.

Measurement is worded "Measure fidelity" in the UI (section, switch,
hidden-settings note, help); the settings, protocol and report fields keep
their names. Its help says what the score is: how closely the JPEG matches
the exported pixels, not a percentage; grain and noise lower it even when
the JPEG looks as good or better (compression smooths noise, which can look
pleasing); use it to compare settings on the same photo, not to judge a
photo. It stays off by default.

## Landing page

Before a folder is open (the same at every level):

- **Drop zone**: "Drop a folder of photos here", one sentence on what the
  app does (16-bit TIFF exports from your photo editor, 8-bit TIFF and PNG
  → perceptually optimized JPEGs, written next to the originals or, in
  download mode, downloaded one by one; no editor is named), then "Not
  sure how much quality you need? A two-minute blind test on your own
  photos shows you. Choose a folder to start it." (Find your sweet spot
  is the signature feature, but its entry stays unavailable until a folder
  is open; not shown where the browser cannot run the encoder), the Choose
  folder… button, and directly below it the privacy guarantee in one
  sentence: "Your photos never leave this device: everything runs in your
  browser, nothing is uploaded." (no network at runtime,
  docs/architecture.md). The footer says the same, shorter: "Everything
  runs on this device. Your photos never leave it."
- **Exporting from your editor**: a compact section under the drop zone.
  The heading with an editor `<select>` beside it (Lightroom Classic,
  Lightroom, Capture One, darktable, Other; accessible name "Your photo
  editor"), the universal line "Export full-resolution, 16-bit RGB TIFF,
  preferably sRGB, with all metadata; by default, PixelPareto removes GPS,
  serial numbers, edit history and face tags itself." ("by default": the
  line is the same whatever is set) and the
  actions *Show detailed instructions* (opens the export
  guide for that editor) and, for Lightroom Classic only, *Download export
  preset* (a real link to the `.lrtemplate`, saved from a blob so it also
  works offline). For other editors the preset link keeps its place but is
  hidden (`visibility`), so switching never moves the page. A select, not a
  segmented control: five names do not fit a row at 390 px.
- The choice is remembered as `prefs.editor` (one of five short values,
  validated on load; default Lightroom Classic, so there is always a
  choice). Reset to defaults keeps the level and the editor.

Both stay while the folder is read, so they don't disappear and reappear.

## Export guides

The header's **Export guide** button and *Show detailed instructions*
open one dialog: an *Editor* select at the top (changing it switches the
steps and the remembered choice, also on the landing page) and at most six
steps for that editor, then shared notes (sRGB is the safe choice; Display
P3, Adobe RGB and ProPhoto RGB keep their profile or are converted to
sRGB, named where the current level shows it: "Convert to sRGB under Color
in Photographer" in Simple, "Convert to sRGB under Color" in Photographer,
"Wide gamut → sRGB under Color" in Expert; names of people and face areas
tagged in the editor are removed by default, kept with "People (names and
face areas) under Metadata" ("… in Expert" at the other levels), names also written as keywords stay; keep raw
files and edits as the archive, never re-encode JPEGs; capture date and
time (EXIF DateTimeOriginal) are preserved). The module menu of darktable
is named in words (the ☰ glyph is `aria-hidden`); boxed UI labels are only
those recorded in docs/editors.md. The title names the editor
("Exporting from darktable"; "Exporting from another editor").

What every guide says: TIFF, 16-bit (integer, not floating point; HDR
output off), sRGB, compression None or ZIP (LZW and PackBits work too, JPEG
inside TIFF does not), full resolution without output sharpening or
watermark, all metadata (PixelPareto's switches decide what reaches the
JPEG), a dedicated folder. Per editor:

- **Lightroom Classic**: the preset download is step 2 (import via *User
  Presets > Import…*); no LZW at 16 bit; if Lightroom writes person
  keywords they stay, Remove Person Info is meant to drop them.
- **Lightroom**: *Custom Settings* → TIF, 16-bit; "if your Lightroom has no
  saved export presets", reuse the previous settings; a note on TIFs reported as tagged Adobe RGB whatever was chosen, with
  Convert to sRGB as the fix.
- **Capture One**: a new export recipe; TIFF 16 bit, None or ZIP;
  sRGB (e.g. sRGB IEC61966-2.1), not "Embed camera profile"; Scale Fixed
  100%.
- **darktable**: bit depth 16 bit (the default is 8), pixel type unsigned
  integer, size 0 × 0, sRGB (not linear, PQ or HLG: PixelPareto warns),
  style none; metadata preferences; the last step saves the export
  settings as a preset (module menu > store new preset…), exports and
  opens the folder.
- **Other**: the generic checklist plus one line each for Photoshop,
  Affinity Photo and DxO PhotoLab.

No preset files for Lightroom (none found as of 8.3.1), Capture One (recipes cannot be
exported or imported) or darktable (export presets are an undocumented
binary blob only darktable can check). Sources, dates and what to
re-verify: docs/editors.md.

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
| Extra detail | Q95 (auto → 4:4:4) | 87.4 | ≈6.8 MB |

Balanced effort stays the default: at 24 MP 4:4:4 it needs only 1–3 % fewer
bytes than Fast for the same score (zenjpeg's legacy trellis above its size
cap; 4–6 % on small images), but it is the product's differentiator and
Fast is one click away. At equal score 4:2:0 is 4–5 % smaller below
SSIMULACRA2 ≈ 79 and within noise from 79 to 82 (docs/benchmarks.md, "Size
& detail scale"), hence Smaller files uses it; going from Q84 4:2:0 to Q85
4:4:4 buys +2.7 SSIMULACRA2 for +24 % bytes. Measurement stays off in
every preset. Chroma is stored as `auto` in every preset; its rule gives
the subsampling above. The values live in one table in
`web/src/settings/presets.ts` (Balanced's are the defaults in model.ts);
the typical sizes of all seven detail stops in another one there
(`DETAIL_STOPS`, medians of the same 12 exports), from which every size
and "N % smaller/larger than Balanced" is derived;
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
- `people` (absent before, also in earlier version-2 documents): true when
  the stored metadata is otherwise Personal library (that choice keeps its
  face tags), else false. Other users, whose JPEGs kept names and face
  areas with XMP, have them removed from then on (docs/decisions.md #17).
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

## Public beta

Everything here is a link the user clicks or text the user copies: the app
fetches nothing (docs/architecture.md, invariant 7). Site links use
`__SITE_URL__` (`PP_SITE_URL`) and open in a new tab with
`rel="noopener noreferrer"`. **`PP_SITE_URL` is empty by default, and then
no site link is rendered at all**: no How it works or Privacy in the footer,
no comparison link on the phone and unsupported screens (their text stays),
and no desktop preview (it has nothing to link to). To get them, set
`PP_SITE_URL` to the site's origin when building for a deployment that has
the site (see docs/deployment.md); the build refuses a value that is not an
absolute http(s) origin. The browser tests build with a test origin
(`playwright.config.ts`).

- **Footer** (navigation "About and feedback"): "Public beta", *Feedback
  (public GitHub issue)*, *Copy diagnostics…*, *How it works*
  (`/technology/`) and *Privacy* (`/privacy/`) on the site, above the build
  line.
- **Feedback**: the GitHub issue form `.github/ISSUE_TEMPLATE/beta-feedback.yml`,
  prefilled with exactly three fields (ids `version`, `level`, `browser`: the
  app version, the current level and the browser family, e.g. "Chrome"; no
  version number, OS or anything else; an e2e test checks that the form has
  these ids). Where feedback goes is visible: the footer link says "public
  GitHub issue", and under every summary: "How did it go?" ("Something
  wrong?" when files failed) *Send feedback* (a public GitHub issue; needs
  a GitHub account) · *Copy diagnostics…*. The link's prefill is refreshed
  when it is about to be used (pointer down, focus). The form itself asks
  for no photos, file names or names of people; `bug-report.yml` likewise.
- **Copy diagnostics…** opens a dialog with the report in a read-only text
  area, so it can be read before anything is copied; *Copy to clipboard*
  copies exactly that text (or selects it where the clipboard is not
  available). The report is built from an allowlist (`ui/feedback.ts`):
  app version, commit and build date; browser family and major version, OS
  family, mobile; capabilities; engine build (relaxed SIMD or SIMD128); level
  and file options; the settings JSON; the plan's and the result's counts;
  input formats as `TIFF-16bit-Deflate (ZIP)×N` (only the format and
  compression names the core reports, else `other`); error codes with counts
  (only the known codes of the core and the app, including `internal` and
  `unknown`, never messages, which can name files; anything
  else becomes `other`); sizes in MB, median megapixels and median stage timings.
  Never file or folder names, paths, error messages, metadata values
  (camera, lens, dates, places, profile names) or image content (unit
  tested).
- **Desktop preview**: on macOS only, in builds with a site, under the
  summary of a batch that converted at least one photo with no failures
  (never on errors, a cancel, in the plan or mid-batch), a quiet card: "**Make this part of your Lightroom workflow.**
  We're exploring PixelPareto for Mac, with native performance, direct
  export from Lightroom Classic and background processing. Planned as a
  one-time purchase of $29; this browser app stays free." (for editors
  other than Lightroom Classic, Lightroom (cloud) included: "Make this part of your
  editor's export." and "watched export folders" instead of the Lightroom
  Classic export) with *Tell me
  more →* (`/desktop/` on the site; following it counts as an answer too) and
  *No thanks*, which hides it for good (`prefs.desktopNoteDismissed`, a
  boolean; Reset keeps it) and moves focus to the summary's first action. It says "exploring" and "planned": nothing
  can be bought.
- **Phones and tablets** (user agent, or iPadOS's touch "Mac"): instead of
  the Download mode banner, a note: "PixelPareto is made for a computer."
  (folders of full-resolution TIFF exports, which phones and tablets cannot
  choose or write next to, and may not have the memory for; open it on a
  desktop computer, ideally Chrome or Edge) and a link to the site's blind
  comparison (`/compare/`), which works there. The app stays usable; its
  memory budget assumes 2 GB where the device does not say.
- **Unsupported browsers** (no WebAssembly SIMD, WebAssembly or workers):
  the error banner says what is missing and what works (Chrome or Edge
  write into the folder; Firefox and Safari 16.4+ download), with the same
  comparison link. The footer says "engine unavailable" instead of
  "engine loading…".

## Not now

Interactive Pareto frontier, automatic quality calibration across speeds,
per-folder size estimates from test encodes, thumbnails in the file table,
strict metadata allowlist for public sharing.
