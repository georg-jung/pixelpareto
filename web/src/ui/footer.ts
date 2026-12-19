/** Footer with build info, source link, licenses and the privacy statement. */

import { openDialog } from './dialog';
import { h, nextId } from './dom';
import { siteUrl } from './feedback';

export const REPO_URL = 'https://github.com/georg-jung/pixelpareto';
/** Generated in CI by scripts/third-party-licenses.sh (cargo-about); absent in dev. */
export const THIRD_PARTY_URL = './third-party-licenses.html';

export function sourceUrl(): string {
  return __GIT_COMMIT__ ? `${REPO_URL}/tree/${__GIT_COMMIT__}` : REPO_URL;
}

export function openLicenses(): void {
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
      h(
        'p',
        { class: 'muted' },
        __HAS_LICENSES__
          ? h(
              'a',
              { href: THIRD_PARTY_URL, target: '_blank', rel: 'noopener' },
              'Third-party licenses (full texts for all Rust dependencies)',
            )
          : 'The full third-party license list is generated for release builds and is not part of this development build.',
      ),
      h(
        'p',
        { class: 'muted small' },
        'The web interface uses no third-party runtime code; build tools are not shipped.',
      ),
    ],
  });
}

/**
 * The diagnostics report, shown read-only before anything is copied. The
 * user decides whether to paste it anywhere; nothing is sent.
 */
export function openDiagnostics(report: string): void {
  const hintId = nextId('diag-hint');
  const text = h('textarea', {
    class: 'diag-text mono',
    readonly: true,
    rows: 14,
    spellcheck: 'false',
    'aria-label': 'Diagnostics report',
    'aria-describedby': hintId,
  });
  text.value = report;
  const status = h('span', { class: 'diag-status', role: 'status' });
  const copy = h('button', { type: 'button', class: 'btn btn-primary' }, 'Copy to clipboard');
  copy.addEventListener('click', () => {
    const done = () => {
      status.textContent = 'Copied. Paste it into your feedback if you like.';
    };
    const manual = () => {
      text.focus();
      text.select();
      status.textContent = 'Selected: press Ctrl+C or ⌘C to copy.';
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(report).then(done, manual);
    else manual();
  });
  openDialog({
    title: 'Diagnostics',
    wide: true,
    describedBy: hintId,
    body: [
      h(
        'p',
        { id: hintId },
        'Technical details that help with a bug report: app version, browser, settings, counts, error codes and timings. No file or folder names, paths, photo information or image content. Nothing is sent: copy it and paste it where you like.',
      ),
      text,
    ],
    actions: [status, copy],
  });
}

export interface FooterDeps {
  engine: HTMLElement;
  /** The feedback form, prefilled for the current level. */
  feedbackUrl(): string;
  /** The current diagnostics report. */
  diagnostics(): string;
}

export interface Footer {
  el: HTMLElement;
  /** Keep the feedback link's prefilled level current. */
  sync(): void;
}

const external = { target: '_blank', rel: 'noopener noreferrer' };

export function footer(deps: FooterDeps): Footer {
  const { engine } = deps;
  const build = __GIT_COMMIT__
    ? h('a', { href: sourceUrl(), ...external, title: `Built ${__BUILD_DATE__}` }, __GIT_COMMIT__.slice(0, 7))
    : h('span', { title: `Built ${__BUILD_DATE__}` }, __GIT_MODIFIED__ ? 'local build (modified)' : 'local build');
  const licensesBtn = h('button', { type: 'button', class: 'linkbtn' }, 'Licenses');
  licensesBtn.addEventListener('click', openLicenses);
  const feedback = h('a', { href: deps.feedbackUrl(), ...external }, 'Feedback');
  const diagnosticsBtn = h(
    'button',
    { type: 'button', class: 'linkbtn', 'aria-haspopup': 'dialog' },
    'Copy diagnostics',
  );
  diagnosticsBtn.addEventListener('click', () => openDiagnostics(deps.diagnostics()));
  const el = h(
    'footer',
    { class: 'footer' },
    h('p', { class: 'privacy' }, 'Everything runs on this device. Your photos never leave it.'),
    h(
      'nav',
      { class: 'footer-links', 'aria-label': 'PixelPareto' },
      h('span', { class: 'beta-tag' }, 'Public beta'),
      feedback,
      diagnosticsBtn,
      h('a', { href: siteUrl('/technology/'), ...external }, 'How it works'),
      h('a', { href: siteUrl('/privacy/'), ...external }, 'Privacy'),
    ),
    h(
      'p',
      { class: 'footer-meta mono' },
      h('span', null, `v${__APP_VERSION__}`),
      build,
      engine,
      h('a', { href: sourceUrl(), ...external }, 'Source code (AGPL-3.0)'),
      licensesBtn,
      __HAS_LICENSES__ && h('a', { href: THIRD_PARTY_URL, target: '_blank', rel: 'noopener' }, 'Third-party licenses'),
    ),
  );
  return {
    el,
    sync() {
      const href = deps.feedbackUrl();
      if (feedback.getAttribute('href') !== href) feedback.setAttribute('href', href);
    },
  };
}
