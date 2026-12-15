/** Lightroom Classic export guidance. */

import { type Child, h } from './dom';

export function lightroomSteps(): HTMLOListElement {
  const step = (title: string, ...body: Child[]) => h('li', null, h('p', null, h('strong', null, title), ' ', ...body));
  const k = (t: string) => h('span', { class: 'mono kbd' }, t);
  return h(
    'ol',
    { class: 'steps' },
    step('Finish your edits', 'in Lightroom Classic.'),
    step('Export to a dedicated folder,', 'for example a new subfolder per shoot.'),
    step(
      'File Settings:',
      'Format ',
      k('TIFF'),
      ', Compression ',
      k('ZIP'),
      ' or ',
      k('None'),
      ' (LZW is not offered at 16 bit), Color Space ',
      k('sRGB'),
      ' (Display P3 or Adobe RGB only if your viewers are color-managed), Bit Depth ',
      k('16 bits/component'),
      '.',
    ),
    step('Image Sizing:', 'off, full resolution.'),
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

export function lightroomNote(): HTMLParagraphElement {
  return h(
    'p',
    { class: 'muted small' },
    'Google Photos and most libraries order photos by EXIF DateTimeOriginal, which PixelPareto preserves.',
  );
}
