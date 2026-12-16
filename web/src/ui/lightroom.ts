/** Lightroom Classic export guidance. */

import { openDialog } from './dialog';
import { type Child, h } from './dom';

/** Lightroom Classic export preset shipped next to index.html (web/public). */
export const PRESET_URL = './pixelpareto-tiff.lrtemplate';
export const PRESET_FILE_NAME = 'PixelPareto 16-bit TIFF.lrtemplate';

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
  const link = h('a', { href: PRESET_URL, download: PRESET_FILE_NAME, class: 'preset-download' }, label);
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

function lightroomSteps(): HTMLOListElement {
  const step = (title: string, ...body: Child[]) => h('li', null, h('p', null, h('strong', null, title), ' ', ...body));
  const k = (t: string) => h('span', { class: 'mono kbd' }, t);
  return h(
    'ol',
    { class: 'steps' },
    step('Finish your edits', 'in Lightroom Classic.'),
    step('Export to a dedicated folder,', 'for example a new subfolder per shoot.'),
    step(
      'Shortcut:',
      presetLink('download the export preset'),
      ' with the settings below. In Lightroom’s Export dialog, right-click ',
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
      ' (Display P3 or Adobe RGB only if your viewers are color-managed), Bit Depth ',
      k('16 bits/component'),
      '.',
    ),
    step('Image Sizing:', 'off, full resolution. Output Sharpening and Watermark: off.'),
    step(
      'Metadata:',
      'include what you want to keep, e.g. ',
      k('All Metadata'),
      '. Lightroom’s "Remove Location Info" works too; PixelPareto also removes GPS by default.',
    ),
    step('Open the folder here and convert,', 'then look through the JPEGs.'),
    step(
      'Keep RAW + catalog as your editable archive.',
      'Re-export from them when needed; never re-encode the JPEGs again, as each lossy generation adds loss.',
    ),
  );
}

function lightroomNote(): HTMLParagraphElement {
  return h(
    'p',
    { class: 'muted small' },
    'Google Photos and most libraries order photos by EXIF DateTimeOriginal, which PixelPareto preserves.',
  );
}

/** The detailed export instructions (header button and landing page). */
export function openLightroomGuide(): void {
  openDialog({ title: 'Exporting from Lightroom Classic', body: [lightroomSteps(), lightroomNote()] });
}
