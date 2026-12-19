# Editor export guidance: sources and status

What the in-app export guides (`web/src/ui/export-guide.ts`) claim about
each editor, where it comes from, and when it was checked. Re-verify the
entries marked *forum* or *not re-verified* first when an editor ships a
major release.

**Last checked: 2026-12-16.**

Source labels:

- **official** – the vendor's documentation or source code, read directly.
- **official (excerpt)** – Adobe helpx and support.captureone.com refuse
  automated fetching (HTTP 403); the statement comes from search-engine
  excerpts of the official page. Check the page in a browser when updating.
- **forum** – community forums, including answers by vendor staff.
- **not re-verified** – long-standing UI knowledge, not confirmed from a
  source on the date above.

What PixelPareto needs (docs/pipeline.md): an RGB or gray TIFF (or PNG)
with 8- or 16-bit **unsigned integer** samples; compression none, LZW,
Deflate/ZIP or PackBits. Floating-point samples (16- or 32-bit), JPEG
inside TIFF, CMYK and Lab are rejected with an explanation. Recognized
profiles (sRGB, Display P3, Adobe RGB, ROMM ProPhoto) are replaced by
compact equivalents, any other profile is embedded as is, untagged means
sRGB; Convert to sRGB converts. Linear and PQ/HLG profiles get a warning
(decisions.md #20). Metadata is filtered by PixelPareto's own switches
(docs/metadata.md), so every guide says "all metadata". By default
(`testdata/default-settings.json`) GPS/location, serial numbers, edit
history and people tags (face regions `mwg-rs:Regions`,
`Iptc4xmpExt:PersonInImage`; the `people` switch, on in Personal library)
are removed; the rest of XMP is kept. People's names that an editor also
writes as keywords stay with the keywords, so the notes say so, and the
Lightroom Classic guide names its own option (Remove Person Info).

## Universal advice (landing page)

"Export full-resolution, 16-bit RGB TIFF, preferably sRGB, with all
metadata; by default, PixelPareto removes GPS, serial numbers, edit
history and face tags itself." Only what the default settings do (names in keywords stay,
said in the notes). Derived from the
requirements above, not from any one editor.

## Lightroom Classic

The only editor with a downloadable preset
(`web/public/pixelpareto-tiff.lrtemplate`; a plain Lua table whose keys
are the Lightroom Classic SDK export-settings keys; the wrapper format is
not documented; `web/test/unit/lightroom-preset.test.ts` pins its shape;
importing it is tested by hand). Import: Export dialog, right-click *User
Presets*, *Import…*.

| Claim | Source |
|---|---|
| Export formats include TIFF; 8 or 16 bits/component | official (excerpt): [basic export workflow](https://helpx.adobe.com/lightroom-classic/desktop/export-photos/exporting-photos-basic-workflow.html), [supported file formats](https://helpx.adobe.com/lightroom-classic/desktop/introduction-to-lightroom-classic/supported-file-formats.html) |
| TIFF compression None / LZW / ZIP; no LZW at 16 bits/component | official (excerpt): [export files to disk](https://helpx.adobe.com/lightroom-classic/help/export-files-disk-or-cd.html) |
| HDR Output enables 32-bit (float) TIFF → keep it off | official (excerpt): [HDR output](https://helpx.adobe.com/lightroom-classic/desktop/process-and-develop-photos/hdr-output.html) |
| Color spaces sRGB, AdobeRGB, ProPhoto RGB, Display P3, Other | official (excerpt); Display P3 not re-verified |
| Metadata *All Metadata*, *Remove Person Info*, *Remove Location Info* | forum ([Adobe community](https://community.adobe.com/questions-675/lr-classic-export-preset-settings-for-metadata-how-to-include-all-except-camera-965116)); exact labels not re-verified |
| Person keywords can be exported as keywords (worded conditionally: our preset sets `includeFaceTagsAsKeywords = false`, unverified); Remove Person Info is meant to drop them (reported unreliable in some versions, hence "is meant to") | forum ([person keywords exported](https://community.adobe.com/t5/lightroom-classic-discussions/person-keywords-exported-to-metadata-why/m-p/9369365/highlight/true), [person info not removed since 11.0](https://community.adobe.com/t5/lightroom-classic-discussions/person-info-not-removed-during-export-since-11-0/td-p/13044431)) |
| Uncompressed = one strip; ZIP = Deflate + predictor 2 in strips | measured on real exports (decisions.md #12) |

## Lightroom (cloud-based desktop app)

Textual guidance only. No user-defined export presets were found (forum,
as of 8.3.1), so the guide words it conditionally ("If your Lightroom has no
saved export presets, …").

| Claim | Source |
|---|---|
| Share icon (top right) or *File > Export…* → *Custom Settings* → File Type *TIF* → Bit Depth 8/16-bit | forum, Adobe staff, 2026-08 ([thread](https://community.adobe.com/questions-680/how-do-i-get-a-tiff-image-after-merging-a-no-of-pictures-1636831)) |
| File types JPG, TIF, DNG, Original; metadata *All metadata* vs *Copyright only* | official (excerpt): [save and share photos](https://helpx.adobe.com/lightroom/desktop/save-share-and-export/save-share-photos.html) |
| Color space sRGB, Display P3, Adobe RGB, ProPhoto RGB | forum, 2020 ([thread](https://community.adobe.com/t5/lightroom-ecosystem-cloud-based-discussions/what-options-should-i-be-able-to-see-in-the-lightroom-export-dialog-under-color-profile-gt-other/m-p/11595937)) |
| TIF exports tagged Adobe RGB whatever was chosen (Oct 2023; "fixed" Dec 2023; still reported in early 2024) | forum, Adobe staff ([1](https://community.adobe.com/bug-reports-679/p-color-space-option-is-missing-in-export-as-tiff-662014), [2](https://community.adobe.com/bug-reports-679/p-export-as-tif-ignores-color-space-662095)). PixelPareto keeps the Adobe RGB profile (correct colors in color-managed viewers); the guide points to Convert to sRGB. |
| No user-defined export presets (as of 8.3.1, June 2025); the previous settings can be reused | forum ([Lightroom Queen](https://www.lightroomqueen.com/community/threads/saving-export-settings.52934/)); no later release note found |
| HDR output exists (→ float TIFF) | official page not fetched ([HDR output](https://helpx.adobe.com/lightroom-cc/using/hdr-output.html)) |
| Full-size dimensions, sharpening and watermark options | not re-verified (the guide words them generically) |
| TIF compression choice | not documented; irrelevant as long as it is not JPEG |

## Capture One (16.x)

No shipped recipe: recipes live in a per-version settings folder, have no
import/export UI and an undocumented format
([forum](https://support.captureone.com/hc/fr/community/posts/360012950797-Recipes-not-migrated-relocated),
[feature request](https://captureone.ideas.aha.io/ideas/FR-I-248)).

| Claim | Source |
|---|---|
| *Export Recipes* tool (formerly Process Recipes, since 14.3) or *File > Export > Images…* | official (excerpt): [export overview](https://support.captureone.com/hc/en-us/articles/4403021653649-Export-overview) |
| TIFF 8 or 16 bit | official (excerpt): [file format in the recipe](https://support.captureone.com/hc/en-us/articles/360002646678-Specifying-file-format-in-the-Process-Recipe-tool) |
| Compression none / LZW / ZIP; LZW not offered at 16 bit | official (excerpt) for the list; forum, older version, for 16 bit ([thread](https://support.captureone.com/hc/de/community/posts/360009677598--SOLVED-No-LZW-for-16-bit-TIFF)). The guide says "None or ZIP" only. |
| ICC profile: any installed profile, or *Embed camera profile* (16-bit TIFF, camera RGB) | official (excerpt) for the profile list; camera profile from calibration-vendor docs ([Calibrite](http://calibrite.com/wp-content/uploads/2024/12/Calibrite-Camera-ICC-Workflows_EN.pdf)) |
| Scale *Fixed 100%* = full size | official (excerpt) |
| Metadata categories can be excluded; default includes all but rating/color tag | official (excerpt): [metadata in the recipe](https://support.captureone.com/hc/en-us/articles/360002649818-Specifying-metadata-in-the-Process-Recipe-tool) |
| Output sharpening / watermark labels | not re-verified (the guide words them generically) |
| No 32-bit float TIFF export | forum ([request](https://support.captureone.com/hc/fr/community/posts/360012448258-32-Bit-TIFF)) |
| TIFF layout and XMP namespaces in exports | unknown; inspect one real export before writing a fixture |

## darktable (5.6.2)

Verified against the source (`master`) and the 5.6 user manual. No
shipped preset: `.dtpreset` files exist
([manual](https://docs.darktable.org/usermanual/stable/en/preferences-settings/presets/)),
but the export module's `op_params` is an undocumented, version-specific
binary blob ([presets.c](https://github.com/darktable-org/darktable/blob/master/src/common/presets.c))
that only darktable can validate. The guide's last step saves the export
settings as a preset in darktable instead.

| Claim | Source |
|---|---|
| Export module: storage *file on disk*, folder pattern with `$(FILE_FOLDER)`, `$(FILE_NAME)` | official: [export module](https://docs.darktable.org/usermanual/stable/en/module-reference/utility-modules/shared/export/) |
| TIFF bit depth 8 / 16 / 32 (float); **default 8 bit** | official: [darktableconfig.xml.in](https://github.com/darktable-org/darktable/blob/master/data/darktableconfig.xml.in), [tiff.c](https://github.com/darktable-org/darktable/blob/master/src/imageio/format/tiff.c) |
| Pixel type at 16 bit: unsigned integer (default) or floating point (half float) | official (tiff.c) |
| Compression uncompressed / deflate / deflate with predictor (default, level 6) | official (tiff.c, config) |
| Size 0 × 0 = full resolution (default); allow upscaling | official (manual) |
| Profiles incl. sRGB (web-safe), Adobe RGB (compatible), Display P3, linear Rec709/Rec2020/ProPhoto, PQ/HLG variants | official: [colorspaces.c](https://github.com/darktable-org/darktable/blob/master/src/common/colorspaces.c) |
| Style: optional, applied at export (append/replace); *none* applies nothing | official: [export module](https://docs.darktable.org/usermanual/stable/en/module-reference/utility-modules/shared/export/) |
| Module menu (☰) > *store new preset…* saves the module's current settings as a preset | official (darktable manual on presets: [presets](https://docs.darktable.org/usermanual/stable/en/preferences-settings/presets/)); exact menu label taken from the research notes, not re-verified in the UI |
| Metadata preferences (module menu ☰ > preferences…): exif, metadata, geo tags, tags, develop history; all on by default | official: [exif.cc](https://github.com/darktable-org/darktable/blob/master/src/common/exif.cc), [metadata_export.c](https://github.com/darktable-org/darktable/blob/master/src/common/metadata_export.c) |
| Develop history is XMP under `http://darktable.sf.net/` | official (exif.cc); PixelPareto removes it with edit history (docs/metadata.md) |
| "B&W as grayscale" writes a gray TIFF with the RGB output profile | official (tiff.c); PixelPareto drops the mismatched profile with a warning |
| `DocumentName` holds the full output path | official (tiff.c); PixelPareto never copies TIFF storage tags |

## Other editors

The generic checklist follows from PixelPareto's requirements. Editor
one-liners shown under "Other":

| Editor | Claim | Source |
|---|---|---|
| Photoshop | 16 Bits/Channel, flatten, Save a Copy as TIFF, image compression ZIP or None (not JPEG) | not re-verified (long-standing UI) |
| Affinity Photo 2 | Export > TIFF, pixel format incl. 16-bit RGB, compression ZIP (default) / LZW / None, embed ICC profile, embed metadata, *Save Affinity layers* | official: [export settings](https://affinity.help/photo2/en-US.lproj/pages/ExportPersona/exportSettings.html) |
| DxO PhotoLab | TIFF 8-bit, 8-bit compressed, 16-bit (uncompressed only per a 2019 forum post; not claimed in the app); ICC sRGB / Adobe RGB / original / custom; profile sometimes not embedded | forum, 2019–2023 ([1](https://forum.dxo.com/t/why-you-dt-use-zip-compression-for-tiff-16bit/8643), [2](https://feedback.dxo.com/t/why-does-photolab-not-embed-icc-profiles-in-output/29849)) |

Not listed in the app: Camera Raw *Save Image…* and ON1 Photo RAW (nothing
re-verified beyond "TIFF, 8/16 bit, color space").

## Labels shown as exact UI labels

The guides box a term (monospace) only when it is the exact label from a
source above; anything else is plain text (e.g. Lightroom Classic's *All
Metadata*, forum only; Capture One's profile name, which varies by system,
is written "sRGB (e.g. sRGB IEC61966-2.1)").

| Editor | Boxed labels |
|---|---|
| Lightroom Classic | File > Export…, Hard Drive, User Presets, Import…, TIFF, None, ZIP, sRGB, 16 bits/component |
| Lightroom | File > Export…, Custom Settings, TIF, 16-bit, All metadata |
| Capture One | Export Recipes, +, TIFF, 16 bit, None, ZIP, Fixed 100% |
| darktable | file on disk, `$(FILE_FOLDER)/pixelpareto/$(FILE_NAME)`, unsigned integer, uncompressed, deflate with predictor, 0 × 0, no, sRGB (web-safe), none, preferences…, store new preset… |
| PixelPareto | Convert to sRGB (Simple names it under Photographer), Wide gamut → sRGB (Expert), People (names and face areas) (Expert; the other levels add "in Expert") |
