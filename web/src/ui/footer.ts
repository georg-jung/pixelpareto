/** Footer with build info, source link, licenses and the privacy statement. */

import { openDialog } from './dialog';
import { h } from './dom';

export const REPO_URL = 'https://github.com/georg-jung/pixelpareto';
/** Generated in CI by scripts/third-party-licenses.sh (cargo-about); absent in dev. */
export const THIRD_PARTY_URL = './third-party-licenses.html';

export function sourceUrl(): string {
  return __GIT_COMMIT__ ? `${REPO_URL}/tree/${__GIT_COMMIT__}` : REPO_URL;
}

async function thirdPartyAvailable(): Promise<boolean> {
  try {
    const r = await fetch(THIRD_PARTY_URL, { method: 'HEAD', cache: 'no-store' });
    return r.ok && (r.headers.get('content-type') ?? '').includes('html');
  } catch {
    return false;
  }
}

export function openLicenses(): void {
  const generated = h('p', { class: 'muted' }, 'Checking for the full third-party license list…');
  const row = (name: string, license: string, note: string, url?: string) =>
    h(
      'tr',
      null,
      h('th', { scope: 'row' }, url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, name) : name),
      h('td', { class: 'mono' }, license),
      h('td', null, note),
    );
  openDialog({
    title: 'Licenses',
    wide: true,
    body: [
      h(
        'p',
        null,
        'PixelPareto is free software under the GNU Affero General Public License v3.0 or later; because it includes zenjpeg (AGPL-3.0-only), this application as a whole is distributed under AGPL-3.0. The complete source code of the version you are using is available at ',
        h(
          'a',
          { href: sourceUrl(), target: '_blank', rel: 'noopener noreferrer' },
          'github.com/georg-jung/pixelpareto',
        ),
        '.',
      ),
      h(
        'table',
        { class: 'lic' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { scope: 'col' }, 'Component'),
            h('th', { scope: 'col' }, 'License'),
            h('th', { scope: 'col' }, 'Use'),
          ),
        ),
        h(
          'tbody',
          null,
          row('PixelPareto', 'AGPL-3.0-or-later', 'This application', REPO_URL),
          row('zenjpeg', 'AGPL-3.0-only', 'JPEG encoder (jpegli-derived)', 'https://github.com/imazen/zenjpeg'),
          row(
            'Compact ICC Profiles',
            'CC0-1.0',
            'Compact sRGB, Display P3, Adobe RGB and ProPhoto profiles',
            'https://github.com/saucecontrol/Compact-ICC-Profiles',
          ),
          row('fast-ssim2', 'BSD-2/BSD-3/MIT', 'SSIMULACRA2 measurement', 'https://github.com/imazen/fast-ssim2'),
          row('moxcms', 'BSD-3-Clause OR Apache-2.0', 'Color management', 'https://github.com/awxkee/moxcms'),
          row(
            'image-tiff, image-png',
            'MIT / MIT OR Apache-2.0',
            'TIFF and PNG decoding',
            'https://github.com/image-rs',
          ),
          row('Other Rust crates', 'various permissive', 'See the full list below'),
        ),
      ),
      generated,
      h(
        'p',
        { class: 'muted small' },
        'The web interface uses no third-party runtime code; build tools are not shipped.',
      ),
    ],
  });
  void thirdPartyAvailable().then((ok) => {
    generated.replaceChildren(
      ok
        ? h(
            'a',
            { href: THIRD_PARTY_URL, target: '_blank', rel: 'noopener' },
            'Third-party licenses (full texts for all Rust dependencies)',
          )
        : document.createTextNode(
            'The full third-party license list is generated for release builds and is not part of this development build.',
          ),
    );
  });
}

export function footer(engine: HTMLElement): HTMLElement {
  const build = __GIT_COMMIT__
    ? h(
        'a',
        { href: sourceUrl(), target: '_blank', rel: 'noopener noreferrer', title: `Built ${__BUILD_DATE__}` },
        __GIT_COMMIT__.slice(0, 7),
      )
    : h('span', { title: `Built ${__BUILD_DATE__}` }, __GIT_MODIFIED__ ? 'local build (modified)' : 'local build');
  const licensesBtn = h('button', { type: 'button', class: 'linkbtn' }, 'Licenses');
  licensesBtn.addEventListener('click', openLicenses);
  const thirdParty = h(
    'a',
    { href: THIRD_PARTY_URL, target: '_blank', rel: 'noopener', hidden: true },
    'Third-party licenses',
  );
  void thirdPartyAvailable().then((ok) => {
    thirdParty.hidden = !ok;
  });
  return h(
    'footer',
    { class: 'footer' },
    h('p', { class: 'privacy' }, 'Everything happens on this computer. No image ever leaves it.'),
    h(
      'p',
      { class: 'footer-meta mono' },
      h('span', null, `v${__APP_VERSION__}`),
      build,
      engine,
      h('a', { href: sourceUrl(), target: '_blank', rel: 'noopener noreferrer' }, 'Source code (AGPL-3.0)'),
      licensesBtn,
      thirdParty,
    ),
  );
}
