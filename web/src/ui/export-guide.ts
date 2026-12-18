/**
 * Export guidance per photo editor and the Lightroom Classic preset.
 * Every claim here is recorded with its source in docs/editors.md.
 */

import type { Editor, Level } from '../settings/model';
import { openDialog } from './dialog';
import { type Child, h, nextId, replace } from './dom';

const EDITORS: readonly { value: Editor; label: string }[] = [
  { value: 'lightroomClassic', label: 'Lightroom Classic' },
  { value: 'lightroom', label: 'Lightroom' },
  { value: 'captureOne', label: 'Capture One' },
  { value: 'darktable', label: 'darktable' },
  { value: 'other', label: 'Other' },
];

/** What every editor should export (the landing page's one line). */
export const UNIVERSAL_ADVICE =
  'Export full-resolution, 16-bit RGB TIFF, preferably sRGB, with all metadata; PixelPareto removes GPS, serial numbers, edit history and people tags itself.';

/** Lightroom Classic export preset shipped next to index.html (web/public). */
const PRESET_URL = './pixelpareto-tiff.lrtemplate';
const PRESET_FILE_NAME = 'PixelPareto 16-bit TIFF.lrtemplate';

function saveAs(href: string, name: string): void {
  const a = h('a', { href, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * Chromium does not route `<a download>` through the service worker, so
 * offline the plain link would fail: fetch the preset (served from the cache
 * when offline) and save it from memory instead.
 */
export function presetLink(label: string): HTMLAnchorElement {
  const link = h('a', { href: PRESET_URL, download: PRESET_FILE_NAME }, label);
  link.addEventListener('click', (e) => {
    e.preventDefault();
    void fetch(PRESET_URL)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        saveAs(url, PRESET_FILE_NAME);
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      })
      .catch(() => saveAs(PRESET_URL, PRESET_FILE_NAME));
  });
  return link;
}

/** A labelled editor <select> (label visible or for screen readers only); `sync()` shows the current choice. */
export function editorSelect(
  get: () => Editor,
  set: (e: Editor) => void,
  label: string,
  visibleLabel = true,
): { el: HTMLElement; sync(): void } {
  const id = nextId('editor');
  const select = h('select', { id, class: 'select' }, ...EDITORS.map((e) => h('option', { value: e.value }, e.label)));
  select.addEventListener('change', () => set(select.value as Editor));
  const sync = () => {
    select.value = get();
  };
  sync();
  return {
    el: h(
      'div',
      { class: 'editor-field' },
      h('label', { for: id, class: visibleLabel ? undefined : 'sr-only' }, label),
      select,
    ),
    sync,
  };
}

const step = (title: string, ...body: Child[]) => h('li', null, h('p', null, h('strong', null, title), ' ', ...body));
/** A UI label as shown (only labels recorded in docs/editors.md). */
const k = (t: string) => h('span', { class: 'mono kbd' }, t);
/** darktable's module menu: named in words, the ☰ glyph only for the eye. */
const moduleMenu = (): Child[] => ['module menu ', h('span', { 'aria-hidden': 'true' }, '☰'), ' > '];
const METADATA = 'PixelPareto decides what goes into the JPEG and removes GPS and people tags by default.';

function steps(editor: Editor): Child[] {
  switch (editor) {
    case 'lightroomClassic':
      return [
        step(
          'Select the photos,',
          'choose ',
          k('File > Export…'),
          ' and Export To ',
          k('Hard Drive'),
          '. Export into a dedicated folder, for example a new subfolder per shoot.',
        ),
        step(
          'Shortcut:',
          presetLink('download the export preset'),
          ' with the settings below. In the Export dialog, right-click ',
          k('User Presets'),
          ', choose ',
          k('Import…'),
          ' and pick the file. It asks for the destination folder on each export.',
        ),
        step(
          'File Settings:',
          'Format ',
          k('TIFF'),
          ', Compression ',
          k('None'),
          ' (fastest to convert) or ',
          k('ZIP'),
          ' (smaller files, but unpacking takes about 1 s per 24 MP photo; LZW is not offered at 16 bit), Color Space ',
          k('sRGB'),
          ', Bit Depth ',
          k('16 bits/component'),
          '. HDR Output off.',
        ),
        step('Image Sizing:', 'off, full resolution. Output Sharpening and Watermark: off.'),
        step(
          'Metadata:',
          `All Metadata. ${METADATA} Lightroom also writes people’s names as keywords, which stay; Remove Person Info is meant to drop them.`,
        ),
        step('Open the folder here and convert,', 'then look through the JPEGs.'),
      ];
    case 'lightroom':
      return [
        step(
          'Select the photos and export:',
          'the Share icon at the top right or ',
          k('File > Export…'),
          ', then ',
          k('Custom Settings'),
          '.',
        ),
        step('File Type', k('TIF'), ', Bit Depth ', k('16-bit'), '.'),
        step(
          'Full size and sRGB:',
          'no resizing, sRGB as the color space. No watermark, no extra sharpening, HDR output off.',
        ),
        step('Metadata:', k('All metadata'), `. ${METADATA}`),
        step('Export to a dedicated folder', 'and open it here.'),
        step(
          'Next time:',
          'if your Lightroom has no saved export presets, reuse your previous settings from the export menu.',
        ),
      ];
    case 'captureOne':
      return [
        step(
          'Create an export recipe:',
          'in the ',
          k('Export Recipes'),
          ' tool, click ',
          k('+'),
          ' and name it, e.g. “PixelPareto 16-bit TIFF”.',
        ),
        step('Format', k('TIFF'), ', ', k('16 bit'), ', Compression ', k('None'), ' or ', k('ZIP'), '.'),
        step(
          'ICC Profile',
          'sRGB (e.g. sRGB IEC61966-2.1), not “Embed camera profile” (many viewers do not show its camera colors correctly). Scale ',
          k('Fixed 100%'),
          ' for full resolution.',
        ),
        step('No output sharpening, no watermark;', 'output location: a dedicated folder.'),
        step('Metadata:', `include all categories. ${METADATA}`),
        step('Export with the recipe,', 'then open the folder here.'),
      ];
    case 'darktable':
      return [
        step(
          'Open the export module',
          'in the lighttable: storage ',
          k('file on disk'),
          ', a dedicated folder, e.g. ',
          k('$(FILE_FOLDER)/pixelpareto/$(FILE_NAME)'),
          '.',
        ),
        step(
          'Format TIFF, bit depth 16 bit:',
          'the default is 8 bit. Pixel type ',
          k('unsigned integer'),
          '; floating point and 32 bit (float) cannot be read. Compression ',
          k('uncompressed'),
          ' or ',
          k('deflate with predictor'),
          '.',
        ),
        step('Full resolution:', 'set size in pixels ', k('0 × 0'), ', allow upscaling ', k('no'), '.'),
        step(
          'Profile',
          k('sRGB (web-safe)'),
          ', or Display P3 / Adobe RGB; not a linear, PQ or HLG profile (PixelPareto warns about those). Style ',
          k('none'),
          '.',
        ),
        step(
          'Metadata',
          '(',
          ...moduleMenu(),
          k('preferences…'),
          '): exif data, metadata and tags on. PixelPareto removes develop history and GPS by default.',
        ),
        step(
          'Save the export settings as a preset',
          '(',
          ...moduleMenu(),
          k('store new preset…'),
          '), export, then open the folder here.',
        ),
      ];
    case 'other':
      return [
        step('Finish your edits', 'and flatten layers.'),
        step(
          'Export or save as TIFF:',
          'RGB, 16 bits per channel, integer (not 32-bit or floating point; HDR output off).',
        ),
        step('Compression:', 'None or ZIP/Deflate; LZW works too. Not JPEG compression inside the TIFF.'),
        step('sRGB with the profile embedded,', 'full resolution, no extra output sharpening, no watermark.'),
        step('All metadata:', METADATA),
        step('Export to a dedicated folder', 'and open it here.'),
      ];
  }
}

/**
 * Where "convert to sRGB" is, by settings level (like existingJpegsPlace):
 * Simple does not show it, and Expert labels it differently.
 */
function convertPlace(level: Level): Child[] {
  if (level === 'simple') return [k('Convert to sRGB'), ' under Color in Photographer'];
  if (level === 'expert') return [k('Wide gamut → sRGB'), ' under Color'];
  return [k('Convert to sRGB'), ' under Color'];
}

function peoplePlace(level: Level): Child[] {
  if (level === 'simple') return ['choose ', k('Personal library'), ' under Photo information in Photographer'];
  if (level === 'expert') return ['turn on ', k('People (names and face areas)'), ' under Metadata'];
  return ['choose ', k('Personal library'), ' under Photo information'];
}

function extras(editor: Editor, level: Level): Child[] {
  const li = (name: string, ...body: Child[]) => h('li', null, h('strong', null, name), ' — ', ...body);
  if (editor === 'lightroom') {
    return [
      h(
        'p',
        null,
        'Some Lightroom versions tagged TIF exports as Adobe RGB whatever color space was chosen. PixelPareto keeps that profile, so colors stay right in color-managed viewers. If a photo’s details show Adobe RGB and you want sRGB JPEGs, choose ',
        ...convertPlace(level),
        '.',
      ),
    ];
  }
  if (editor === 'other') {
    return [
      h(
        'ul',
        null,
        li(
          'Photoshop',
          'Keep the document in 16 Bits/Channel (Image > Mode), flatten, then Save a Copy as TIFF with image compression ZIP or None (not JPEG).',
        ),
        li(
          'Affinity Photo',
          'Export as TIFF with a 16-bit RGB pixel format, compression ZIP or None, ICC profile and metadata embedded, Save Affinity layers off.',
        ),
        li(
          'DxO PhotoLab',
          'Export to disk as TIFF 16-bit with ICC profile sRGB. A file without a profile is read as sRGB, so an untagged Adobe RGB export would look dull.',
        ),
      ),
    ];
  }
  return [];
}

function notes(level: Level): Child[] {
  return [
    h(
      'p',
      { class: 'muted small' },
      'sRGB is the safe choice. Display P3, Adobe RGB and ProPhoto RGB work too: PixelPareto keeps the profile in the JPEG, or converts to sRGB with ',
      ...convertPlace(level),
      ', for viewers that are not color-managed.',
    ),
    h(
      'p',
      { class: 'muted small' },
      'By default, PixelPareto removes names of people and face areas tagged in your editor; to keep them, ',
      ...peoplePlace(level),
      '. Names your editor also writes as keywords stay; remove those in your editor if the JPEGs should not name people.',
    ),
    h(
      'p',
      { class: 'muted small' },
      'Keep your raw files and edits as the archive and export again when needed; never re-encode the JPEGs, as each lossy generation adds loss. Google Photos and most libraries order photos by capture date and time (EXIF DateTimeOriginal), which PixelPareto preserves.',
    ),
  ];
}

function guideTitle(editor: Editor): string {
  const label = EDITORS.find((e) => e.value === editor)?.label;
  return editor === 'other' || !label ? 'Exporting from another editor' : `Exporting from ${label}`;
}

/**
 * The detailed export instructions (header button and landing page); the
 * editor can be switched inside. `level` decides where settings are named.
 */
export function openExportGuide(editor: Editor, level: Level, setEditor: (e: Editor) => void): void {
  let current = editor;
  const content = h('div', { class: 'guide' });
  const render = () =>
    replace(content, h('ol', { class: 'steps' }, ...steps(current)), ...extras(current, level), ...notes(level));
  const field = editorSelect(
    () => current,
    (e) => {
      current = e;
      setEditor(e);
      render();
      const title = dlg.querySelector('.dlg-title');
      if (title) title.textContent = guideTitle(e);
    },
    'Editor',
  );
  render();
  const dlg = openDialog({ title: guideTitle(current), body: [field.el, content] });
}
