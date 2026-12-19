/**
 * The DOM side of the beta feedback (feedback.ts builds the URLs and the
 * report): links out of the app and the diagnostics dialog.
 */

import { openDialog } from './dialog';
import { h, nextId, type Props } from './dom';
import { siteUrl } from './feedback';

/** A link to a page of the product website, or null when the build has no site. */
export function siteLink(path: string, text: string, props: Props = {}): HTMLAnchorElement | null {
  const href = siteUrl(path);
  return href ? h('a', { ...props, href, target: '_blank', rel: 'noopener noreferrer' }, text) : null;
}

/**
 * A link to the feedback form whose prefill follows the current settings:
 * the href is refreshed whenever the link is about to be used (hover,
 * pointer, keyboard focus, click), which covers the status bar, middle
 * click, "open in new tab" and screen-reader activation.
 */
export function feedbackLink(text: string, url: () => string): HTMLAnchorElement {
  const a = h(
    'a',
    {
      href: url(),
      target: '_blank',
      rel: 'noopener noreferrer',
      title: 'Opens a public GitHub issue form; needs a GitHub account',
    },
    text,
  );
  const refresh = () => a.setAttribute('href', url());
  for (const ev of ['pointerenter', 'pointerdown', 'focus', 'click']) a.addEventListener(ev, refresh);
  return a;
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
        'Technical details that help with a bug report: app version, browser, settings, counts, error codes and timings. No file or folder names, paths, camera, lens, date, place or other metadata values, and no image content. Nothing is sent: copy it and paste it where you like.',
      ),
      text,
    ],
    actions: [status, copy],
  });
}
