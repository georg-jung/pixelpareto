/**
 * Explanations behind the "?" buttons. Concise and accurate; no marketing.
 */

import { DETAIL_STOPS, PRESETS, presetMeta, sizeText, stopMeta, typicalMb } from '../settings/presets';
import { type Child, h } from './dom';

export interface HelpTopic {
  title: string;
  body: () => Child[];
}

const p = (...c: Child[]) => h('p', null, ...c);
const li = (...c: Child[]) => h('li', null, ...c);
const b = (t: string) => h('strong', null, t);

export const HELP: Record<string, HelpTopic> = {
  preset: {
    title: 'Quality presets',
    body: () => [
      p(
        'A preset sets a fixed quality, chroma subsampling, progressive mode and effort, and turns off target quality. It leaves photo information (metadata), color and fidelity measurement alone. Settings that match no preset show as "Custom"; switching between Simple, Photographer and Expert never changes them.',
      ),
      h(
        'ul',
        null,
        ...PRESETS.map((x) =>
          li(
            b(x.name),
            ` — ${presetMeta(x.values)} (automatic chroma), ${x.values.progressive} progressive, ${x.values.effort} effort; typically ${sizeText(typicalMb(x.values) as number)} for a 24 MP photo. ${x.summary}`,
          ),
        ),
      ),
      p(
        'Sizes are typical values for 24-megapixel photos; the real size depends on the photo (fine texture and noise need more bytes). "Find your sweet spot…", under the presets, compares quality levels blind on one of your own photos; afterwards Simple also offers "Your sweet spot", or marks the preset it equals.',
      ),
    ],
  },
  detail: {
    title: 'File size & detail',
    body: () => [
      p(
        'Moving right keeps more fine detail and makes every file larger. The three labelled stops are the presets of Simple; Balanced, in the middle, is the default. Each stop is a quality value with automatic chroma subsampling: from Balanced up, color is kept at full resolution (4:4:4).',
      ),
      h(
        'ul',
        null,
        ...DETAIL_STOPS.map((d) => li(b(d.name), ` — ${stopMeta(d)}; typically ${sizeText(d.mb)} for a 24 MP photo`)),
      ),
      p(
        'Sizes are typical for 24-megapixel exports with Optimized speed; fine texture and noise need more bytes. With Fast speed (or Expert encoder choices) no size is shown.',
      ),
      p(
        'Settings that are not on a stop (chosen under Expert, or by the comparison) show as "Custom" and stay as they are until you choose a stop: move the slider, or click it or press Enter or Space to take the stop it rests on.',
      ),
    ],
  },
  speed: {
    title: 'Speed',
    body: () => [
      h(
        'ul',
        null,
        li(
          b('Fast'),
          ' — fast effort (no trellis optimization): about 2.5× faster in the browser. Quality is not re-calibrated: at the same detail stop the JPEG has slightly lower quality (on 24 MP photos, Fast at quality 87 scores like Optimized at 85, with about 2.6 % more bytes).',
        ),
        li(b('Optimized'), ' — balanced effort with trellis optimization. The default.'),
      ),
      p(
        'Progressive scan search (Expert, "Progressive: Search") saved less than 0.6 % for about 2.5× the encode time in the benchmark, so it is not offered here. When it, or baseline JPEG, is chosen under Expert, Speed shows "Custom".',
      ),
    ],
  },
  quality: {
    title: 'Quality',
    body: () => [
      p(
        'This is zenjpeg’s quality scale, derived from jpegli. Each value maps to a ',
        h('em', null, 'perceptual distance'),
        ', so the same number means about the same visible loss on every photo. It is ',
        b('not'),
        ' the libjpeg or Photoshop quality scale: 90 here is not the same file as "90" elsewhere.',
      ),
      h(
        'ul',
        null,
        li(
          b('~87–90'),
          ' — high quality: on real 24 MP exports, quality 87 with 4:4:4 scores a median SSIMULACRA2 of 82; differences show only on close inspection.',
        ),
        li(b('95 and above'), ' — for very close inspection and fine textures.'),
        li(b('Below ~75'), ' — artifacts start to appear in smooth areas such as skies and skin.'),
      ),
      p(
        'The buttons above the slider are the seven stops of Photographer’s File size & detail, named the same way (the three presets by name, the others by quality). Choosing one sets its quality with automatic chroma and turns target quality off; effort and progressive mode stay as they are. A small square marks your sweet spot.',
      ),
    ],
  },
  chroma: {
    title: 'Chroma subsampling',
    body: () => [
      p('JPEG can store color detail at lower resolution than brightness detail.'),
      h(
        'ul',
        null,
        li(
          b('Auto'),
          ' — 4:4:4 at quality 85 and above, 4:2:0 below. Based on jpegli’s study with human ratings: at high quality, full-resolution color is the more efficient choice; at lower quality, the bits are better spent on brightness.',
        ),
        li(b('4:4:4'), ' — full color resolution. Best for saturated edges, red/blue detail and text.'),
        li(b('4:2:2'), ' — half horizontal color resolution; a middle ground.'),
        li(b('4:2:0'), ' — quarter color resolution; smallest.'),
      ),
    ],
  },
  progressive: {
    title: 'Progressive mode',
    body: () => [
      h(
        'ul',
        null,
        li(
          b('Standard'),
          ' — progressive JPEG with jpegli’s scan script. Loads coarse-to-fine and is usually smaller than baseline. The default.',
        ),
        li(
          b('Search'),
          ' — tries 64 scan scripts and keeps the smallest result: less than 0.6 % smaller on 24 MP exports, about 2.5× slower to encode.',
        ),
        li(
          b('Sequential'),
          ' — baseline JPEG for maximum compatibility with very old decoders and some embedded devices.',
        ),
      ),
    ],
  },
  effort: {
    title: 'Effort',
    body: () => [
      p('How hard the encoder works to make the file smaller at the same visual quality.'),
      h(
        'ul',
        null,
        li(
          b('Fast'),
          ' — skips trellis optimization: about 2.5× faster in the browser. At the same quality setting, files come out a little smaller but with measurably lower quality; for the same measured quality they need more bytes: +1–3 % for 24 MP photos at 4:4:4, +4–6 % for small images and about 6 % at 4:2:0.',
        ),
        li(b('Balanced'), ' — adds trellis optimization of the coefficients. The default.'),
      ),
    ],
  },
  color: {
    title: 'Color',
    body: () => [
      h(
        'ul',
        null,
        li(
          b('Preserve'),
          ' — keeps the source color space (sRGB, Display P3, Adobe RGB, ProPhoto RGB). When the profile is a recognized standard one, a compact equivalent ICC profile is embedded; otherwise the original profile is. Colors look right in color-managed viewers.',
        ),
        li(
          b('Convert wide-gamut to sRGB'),
          ' — converts Display P3, Adobe RGB and ProPhoto RGB pixels to sRGB. Choose this when viewers may not be color-managed (some web services, older devices). sRGB sources are unchanged.',
        ),
      ),
    ],
  },
  metadata: {
    title: 'Metadata',
    body: () => [
      p(
        'Choose what is copied from each source image into its JPEG. Photographer offers three combinations of the switches below: Photography (the defaults), Personal library (Photography plus serial numbers and people; it also turns GPS location on) and Minimal (color profile, creator and copyright only: no capture data). GPS location has its own switch next to them.',
      ),
      h(
        'ul',
        null,
        li(
          b('ICC profile'),
          ' — the color profile. When off, sRGB JPEGs get none; a wide-gamut source (Display P3, Adobe RGB, ProPhoto) still keeps its profile under "Preserve", because its colors would be wrong without it.',
        ),
        li(
          b('Camera & capture EXIF'),
          ' — capture date and time, camera, lens, exposure. Photo libraries such as Google Photos sort by EXIF DateTimeOriginal.',
        ),
        li(
          b('GPS location'),
          ' — off by default for privacy. When off, GPS coordinates are removed from EXIF and XMP, and the structured location fields (city, state, country, sublocation, Dublin Core coverage, and vendor fields named "location") from XMP and IPTC. Free text and unrecognized vendor fields are not rewritten: a place named in a caption, title or keyword stays. Anyone you send a photo with GPS data to can see where it was taken.',
        ),
        li(b('XMP'), ' — title, caption, keywords and rating as written by your photo editor.'),
        li(
          b('Edit history'),
          ' — develop settings and history that editors such as Lightroom, Camera Raw and darktable store in XMP. Large and rarely useful in a delivered JPEG; off by default.',
        ),
        li(b('IPTC'), ' — the legacy IPTC-IIM block (captions, keywords) for older software.'),
        li(b('Print resolution'), ' — the DPI value. Does not change pixels.'),
        li(
          b('Serial numbers'),
          ' — camera body and lens serial numbers. They can identify you across photos; off by default.',
        ),
        li(
          b('People'),
          ' — names of people shown and the face areas tagged in your photo editor (XMP person and region fields, as written by Lightroom, digiKam, ACDSee or Windows). Off by default, on in Personal library. Names your editor also writes as keywords are keywords and stay with XMP and IPTC.',
        ),
        li(
          b('Creator and copyright'),
          ' — artist, copyright notice, rights and usage terms, credit, source and creator contact, in EXIF, XMP and IPTC. Kept even when those switches are off, so you can share your copyright without your capture data; when off, removed from all of them.',
        ),
      ),
      p(
        'Always: TIFF storage tags are rebuilt for the JPEG, the EXIF orientation is applied to the pixels (the JPEG is stored upright), and maker notes are dropped.',
      ),
    ],
  },
  measure: {
    title: 'Measure fidelity',
    body: () => [
      p(
        'Measures how closely each JPEG matches the exported pixels (the exact pixels handed to the encoder) and reports SSIMULACRA2 and PSNR. Off by default. In Chrome, Edge and Firefox it roughly triples conversion time and normally gives the same scores as the command-line tool. Browsers without the instructions it needs (relaxed SIMD; Safari as of 2026) measure about five times slower, which then takes most of the batch time, and their scores for 16-bit photos can differ by a few hundredths. In target mode the scores are always measured.',
      ),
      h(
        'ul',
        null,
        li(
          b('SSIMULACRA2'),
          ' — a perceptual score, not a percentage: 90+ is very hard to tell from the original at normal viewing, 70–90 high quality, below 50 visibly degraded.',
        ),
        li(
          b('PSNR'),
          ' — classic signal-to-noise ratio in dB. Higher is better but it correlates poorly with what you see.',
        ),
      ),
      p(
        'Grain and noise lower the score even when the JPEG looks as good as the original, or better: compression smooths some noise away, which can look pleasing, but it is a difference all the same. Use the scores to compare settings on the same photo, not to judge a photo or to compare different photos.',
      ),
      p(
        'Note on file sizes: a reduction of around 97% compared to an uncompressed 16-bit TIFF is expected and says little about JPEG efficiency: most of it comes from 16 → 8 bits and from any lossy compression at all.',
      ),
    ],
  },
  target: {
    title: 'Target quality (SSIMULACRA2)',
    body: () => [
      p(
        'Searches for a small file that reaches this measured score: up to 7 encodes and measurements per photo, keeping the smallest attempt that reaches the target. Expect 5–10× slower conversion.',
      ),
      p(
        'The Quality value becomes the starting point of the search. Automatic chroma uses 4:4:4 for targets of 75 and above.',
      ),
      h(
        'ul',
        null,
        li(b('90'), ' — very hard to tell from the original at normal viewing.'),
        li(
          b('≈82'),
          ' — the median of real 24 MP Lightroom exports at the default quality 87 (Balanced); quality 95 scores ≈87.',
        ),
      ),
      p(
        'If no attempt reaches the target, the one with the highest score is kept and the file is flagged with a warning.',
      ),
    ],
  },
  existing: {
    title: 'Existing JPEGs',
    body: () => [
      p(
        'What to do when the JPEG for a source image already exists (names are compared ignoring case and Unicode normalization).',
      ),
      h(
        'ul',
        null,
        li(
          b('Skip'),
          ' — leave the existing JPEG alone and do not convert. Re-running a batch continues where it stopped. The default.',
        ),
        li(b('Keep both'), ' — write the new JPEG as "name (2).jpg".'),
        li(
          b('Replace'),
          ' — overwrite the existing JPEG. The choice is remembered; a Replace from an earlier visit is confirmed once per visit before JPEGs are overwritten.',
        ),
      ),
      p(
        'Originals are never modified. JPEGs are first written as hidden ".name.jpg.….pixelpareto-partial" files and renamed when complete, so an interrupted batch does not leave a half-written JPEG under the final name. An empty JPEG left by an interrupted write is replaced, not skipped.',
      ),
    ],
  },
  recursive: {
    title: 'Subfolders',
    body: () => [
      p(
        'When on, images in subfolders are converted too. Hidden folders (starting with ".") are skipped. The folder is listed once when the batch is planned. JPEGs created during the run are never picked up as inputs.',
      ),
    ],
  },
  workers: {
    title: 'Parallel workers',
    body: () => [
      p('The most photos converted at the same time. Auto leaves one CPU core free when possible and uses at most 6.'),
      p(
        'Memory decides how many of these run at once. Before each photo starts, PixelPareto reads its dimensions and estimates the memory it needs. Photos start only while the total fits in half of the memory the browser reports, at most 4 GB. Large panoramas therefore run with fewer photos alongside them, and a photo too large for that budget runs alone. A number you choose here is an upper limit, and the memory check still applies.',
      ),
      p(
        'If conversions fail with "out of memory" or the tab crashes, reduce this number. Changes apply to the running batch as workers become free.',
      ),
    ],
  },
  compare: {
    title: 'Comparing original and JPEG',
    body: () => [
      p(
        'The comparison encodes one photo exactly as the batch would, with the settings on the right, and shows it next to the original. Size, SSIMULACRA2 and PSNR are those of the JPEG the batch would write with these settings, metadata included.',
      ),
      p(
        'After a change, the photo is encoded again after a short pause. The JPEG and its size appear first. SSIMULACRA2 and PSNR follow, because measuring takes longer than encoding (2–3 times as long; without relaxed SIMD, as in Safari, over 10 times). Until then the previous result stays on screen. An encode for settings you have already changed may still finish; it is shown, labelled under "Encoded with", but not measured. Measuring runs alongside, so you can pan, zoom and switch views meanwhile. A measurement or target search still running for old settings is abandoned.',
      ),
      h(
        'ul',
        null,
        li(
          b('Split'),
          ' — original on the left, JPEG on the right. Drag the divider or focus it and use the arrow keys.',
        ),
        li(b('Original'), ' / ', b('JPEG'), ' — one image alone; switch with O and J to flip between them.'),
        li(
          b('Difference'),
          ' — how far each pixel of the JPEG is from the original, per color channel and amplified (×4 to ×32). Black means identical apart from rounding to 8 bits (a 16-bit original never turns fully black at high amplification). It shows where the encoder spent its loss, not how visible it is: SSIMULACRA2 judges visibility.',
        ),
        li(
          b('Fit, 100%, 200%'),
          ' — 100% shows one photo pixel per screen pixel. Drag, scroll or use the arrow keys to pan; both sides always show the same spot. Double-click toggles between Fit and 100% at that point.',
        ),
      ),
      p(
        'The original is shown color-managed in the same space as the JPEG. A wide-gamut source kept in its color space (Adobe RGB, ProPhoto, Display P3) is converted to sRGB for the screen with the same conversion as "Convert to sRGB". Both sides are converted, so they stay comparable. Very saturated colors may then look clipped on both sides, even though the JPEG keeps them.',
      ),
      p(
        'The preset buttons (',
        PRESETS.map((x) => x.name).join(', '),
        ') set quality, chroma, progressive mode and effort to that preset, so you can flip between them on this photo.',
      ),
      p(
        b('Apply to batch'),
        ' puts quality, target, chroma, progressive, effort and color into the settings panel. Metadata settings are always taken from the panel. The comparison only reads the photo: it writes nothing to the folder, and closing it frees its memory.',
      ),
    ],
  },
  'sweet-spot': {
    title: 'Find your sweet spot',
    body: () => [
      p(
        'The smallest JPEG you’d be happy to keep. Two rounds of a blind comparison per photo: A and B are the photo at two quality levels, in random order, and nothing tells you which is which until the end. One photo gives a result; up to five make it a calibration for the folder.',
      ),
      h(
        'ul',
        null,
        li(
          b('Round 1'),
          ' — Balanced against a level a little smaller. If you prefer Balanced, round 2 compares it with Extra detail; otherwise (also with no visible difference) it compares Smaller files with the level between Smaller files and Balanced.',
        ),
        li(
          b('Round 2'),
          ' — the larger of the two if you preferred it, otherwise the smaller. "No visible difference" always takes the smaller one.',
        ),
      ),
      p(
        'Each round starts at the size you normally view your photos (Fit). Switch between A and B with the buttons, the A and B keys or Space; both keep the same zoom and position. If you’re unsure, zoom in on faces, textures or fine details. You can answer once you have seen both.',
      ),
      p(
        'A and B are encoded exactly as a batch would after "Use my sweet spot": with your other settings (speed, progressive mode, color, photo information), and only the quality level (and its chroma) chosen for you; target quality is off. After each photo you see which side was which, the JPEG sizes of this photo, and your sweet spot with its typical size per 24 MP photo (when your speed and settings are the ones those sizes were measured with).',
      ),
      p(
        b('Next photo'),
        ' picks another photo spread across the folder (you can also choose one from the list). Try 3 to 5 different ones: portraits, foliage, night scenes, fine detail. Your sweet spot is the level that was enough on every photo; with 5 photos, one photo may ask for more (the result says which level it preferred). You also see how much smaller or larger it is than Balanced on these photos, and an estimate for all the photos to convert (when there are more than you tested); sizes of levels that were not compared on a photo are estimated from its Balanced size. "Redo this photo" asks again on the current photo; to start a new calibration, close and reopen.',
      ),
      p(
        'The result is saved as ',
        b('Your sweet spot'),
        ': Simple offers it next to the presets (like them, at Optimized speed), or marks the preset it equals; a new comparison replaces it and "Reset to defaults" forgets it. Photographer and Expert mark it on their scale of quality levels. "Use my sweet spot" chooses it now (in Photographer and Expert, a stop of that scale). Only the quality level and the number of photos are stored, nothing about the photos.',
      ),
      p('The view only reads the photos and writes nothing to the folder; closing it frees its memory.'),
    ],
  },
};
