# PixelPareto

**The final JPEG stage for your photo editor: perceptually optimized JPEGs, locally, in your browser.**

**Use it:** https://pixelpareto.gjung.com/ (Chrome or Edge on a desktop computer)

Export 16-bit TIFFs from Lightroom Classic, Lightroom, Capture One,
darktable or any other capable editor, drop the folder onto PixelPareto and
get small, high-quality, universally compatible JPEGs next to the
originals, with the photographic metadata you want to keep (capture time
with time zone, camera, lens, exposure, copyright, keywords) — ready for
Google Photos or any other service.

- **Local-first.** Everything runs in your browser via WebAssembly. No upload,
  no account, no analytics, no third-party requests.
- **Works offline after the first visit.** Install PixelPareto from your browser’s address bar.
- **Better compression at the same quality.** The encoder is
  [zenjpeg](https://github.com/imazen/zenjpeg): trellis coefficient
  optimization plus jpegli's perceptual adaptive quantization (at balanced
  effort, above ≈22 MP at 4:4:4 or ≈44 MP at 4:2:0 zenjpeg uses its older
  trellis, which ignores AQ; see [docs/benchmarks.md](docs/benchmarks.md)).
  At the same SSIMULACRA2 score and chroma subsampling, on 65 public
  photos (under 3 MP), files are a median 5–6 % smaller than Google
  jpegli's (smaller on every photo), 10 % (4:2:0) to 20 % (4:4:4) smaller
  than MozJPEG's (default settings) and 16–17 % smaller than
  libjpeg-turbo's; on real Lightroom exports, 9–18 % smaller than
  libjpeg-turbo's. Output is plain 8-bit JPEG that every device opens.
- **Full precision.** 16-bit samples reach the encoder without an 8-bit
  intermediate; colors are carried exactly (sRGB, Display P3, Adobe RGB,
  ProPhoto RGB) with a compact embedded ICC profile.
- **Metadata done carefully.** Photographic EXIF/XMP/IPTC is carried over;
  TIFF storage details are rebuilt; GPS, structured location fields, serial
  numbers and edit history (Lightroom, darktable) are removed from *every*
  container unless you keep them, and so are face tags (names and face
  areas; free text such as captions and keywords is not rewritten).
  Creator and copyright are a switch of their own, so you can keep your
  copyright and leave out the capture data. Verified with ExifTool.
- **Safe with your files.** Originals are only read. JPEGs are written
  atomically; existing files are skipped by default; interrupted batches
  resume where they stopped.

## Quick start

Use a current Chrome or Edge (desktop): they can write the JPEGs straight
into your folder. Other browsers work too, with downloads instead.

```bash
git clone https://github.com/georg-jung/pixelpareto && cd pixelpareto
make setup   # Rust (pinned via rust-toolchain.toml), npm packages, Playwright
make dev     # builds the WebAssembly modules and starts the app
```

Open the printed URL, drop your export folder (or click **Choose folder…**),
check the plan, and press **Start**. The settings start in **Simple**: pick
*Smaller files*, *Balanced* (default) or *Extra detail*, and whether GPS
location is kept. **Photographer** and **Expert** show more controls over the
same settings.

Requirements: [rustup](https://rustup.rs), Node.js 26 (see `web/.nvmrc`).
Optional for the full test suite: ExifTool, libtiff tools, libjpeg-turbo
(`brew install exiftool libtiff jpeg-turbo`).

### Command line

The same engine as a native CLI:

```bash
cargo run --release -p pixelpareto-cli -- convert ~/Exports/2026-trip
cargo run --release -p pixelpareto-cli -- convert --quality 93 --measure --report report.json ~/Exports/2026-trip
cargo run --release -p pixelpareto-cli -- --help
```

## Exporting from your editor

Export **full-resolution, 16-bit RGB TIFF, preferably sRGB, with all
metadata**; by default, PixelPareto removes GPS, serial numbers, edit
history and face tags (names and face areas) itself. Names your editor also writes as
keywords stay; remove them there if needed. Compression None or ZIP (LZW
and PackBits work too; not JPEG inside TIFF), integer samples (not
floating point, HDR output off), no output resizing, sharpening or
watermark, into a dedicated folder. Display P3, Adobe RGB and ProPhoto RGB
work too: the profile is kept, or converted with *Convert to sRGB*.

The app's **Export guide** has at most six steps each for Lightroom Classic,
Lightroom, Capture One, darktable and other editors (Photoshop, Affinity
Photo, DxO PhotoLab). Lightroom Classic gets a ready-made export preset
([`pixelpareto-tiff.lrtemplate`](web/public/pixelpareto-tiff.lrtemplate);
import it via *User Presets > Import…* in the Export dialog). darktable exports 8-bit TIFF by default: set
**16 bit**, pixel type *unsigned integer*. Sources and the date each claim
was checked: [docs/editors.md](docs/editors.md).

Keep the raw files and your edits as the editable archive. Don't convert
JPEGs to JPEGs again: every lossy generation loses detail. Export from your
editor again instead.

## Settings in brief

Three levels show the same settings with more or less detail; switching
levels never changes them ([docs/ux.md](docs/ux.md)).

| Level | Shows |
|---|---|
| Simple | Quality preset, GPS location on/off, a comparison and a blind "find your sweet spot" test on one of your photos |
| Photographer | File size & detail (seven stops, Balanced in the middle, typical size per stop), speed (Fast/Optimized), color, photo information, existing JPEGs, subfolders |
| Expert | Every control below, all metadata switches, Measure fidelity, workers |

| Preset | Settings | Median SSIMULACRA2 | Typical 24 MP JPEG |
|---|---|---:|---:|
| Smaller files | Q78 · 4:2:0 | 76.6 | ≈2.4 MB |
| Balanced (default) | Q87 · 4:4:4 | 82.3 | ≈3.8 MB |
| Extra detail | Q95 · 4:4:4 | 87.4 | ≈6.8 MB |

Measured on 12 real 24 MP exports (docs/benchmarks.md). The presets store
automatic chroma, which gives the subsampling shown.

| Setting | Default | What it does |
|---|---|---|
| Quality | 87 | zenjpeg's jpegli-derived scale (perceptual distance, not libjpeg's scale). 87 (4:4:4) scores a median SSIMULACRA2 of 82.3 on real 24 MP exports. |
| Chroma | Auto | 4:4:4 at quality ≥ 85, 4:2:0 below (per jpegli's human-rated study). |
| Progressive | Standard | Search tries 64 scan scripts (< 0.6 % smaller on 24 MP exports, ~2.5× slower; Expert only); Sequential for very old decoders. |
| Effort | Balanced | Fast skips trellis optimization: ~2.5× faster in the browser, ~2–3 % larger at equal quality. |
| Target quality | off | Finds the smallest file reaching a measured SSIMULACRA2 score (several encodes per photo). |
| Location | removed | GPS and location names, from EXIF, XMP and IPTC. |
| People | removed | Names of people and face areas tagged in your editor (XMP); kept in Personal library. |
| Creator and copyright | kept | Artist, copyright, rights, credit, creator contact, in EXIF, XMP and IPTC, even when those are off. |
| Photo information | Photography | Photographer level: *Photography* (defaults), *Personal library* (+ serial numbers and people; GPS only with its own switch), *Minimal* (ICC profile, creator and copyright only). |

The CLI uses the same defaults (`Settings::default()`, checked against
`testdata/default-settings.json` by the Rust and the web tests).

## How it works

```
TIFF/PNG ─► decode (stored 16-bit code values) ─► upright ─► color (ICC)
        ─► zenjpeg (f32, full precision) ─► EXIF/XMP/IPTC/ICC segments ─► JPEG
```

A Rust core (`crates/pixelpareto-core`) does all image and metadata work. It
is compiled to WebAssembly and run in a pool of Web Workers, one photo per
worker; the UI is plain TypeScript. See
[docs/architecture.md](docs/architecture.md),
[docs/pipeline.md](docs/pipeline.md), [docs/metadata.md](docs/metadata.md)
and the reasoning behind each choice in [docs/decisions.md](docs/decisions.md).

## Limitations

- Inputs: TIFF and PNG with 8/16-bit RGB or gray. No CMYK, Lab,
  floating-point (16- or 32-bit float), JPEG-in-TIFF, layered files or RAW.
  Multi-page TIFFs: the first page is converted.
- Up to 120 megapixels per image; roughly 0.5–1 GB of memory per parallel
  worker for 24 MP 16-bit images.
- Writing into folders requires the File System Access API (Chrome, Edge).
- Quality measurements use SSIMULACRA2 and PSNR, not human studies.

## Development

`make help` lists the commands (`make test`, `make lint`, `make e2e`,
`make bench`, …). Contributors and AI agents: start with
[AGENTS.md](AGENTS.md).

## License

GNU Affero General Public License v3.0 or later ([LICENSE](LICENSE)),
required by the zenjpeg encoder (AGPL-3.0 or commercial). The source of any
deployed version must be available; the app links to it. Bundled compact ICC
profiles: CC0 ([assets/icc](assets/icc)). Third-party notices are generated
into the web build (`third-party-licenses.html`).
