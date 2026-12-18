/**
 * Native <dialog> based modal: focus moves in, background is inert, Esc and
 * the close button close it, and focus returns to the opener.
 */

import { type Child, h, nextId } from './dom';
import { HELP } from './help';

export interface DialogOptions {
  title: string;
  body: Child[];
  /** Wider layout for long content. */
  wide?: boolean;
  /** Extra class on the <dialog>, for views with their own layout. */
  className?: string;
  actions?: Child[];
  /** Id of an element in `body` that screen readers announce with the title. */
  describedBy?: string;
}

export function openDialog(opts: DialogOptions): HTMLDialogElement {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = nextId('dlg-title');
  const close = h('button', { type: 'button', class: 'btn btn-quiet dlg-close', 'aria-label': 'Close' }, 'Close');
  const dlg = h(
    'dialog',
    {
      class: `dlg${opts.wide ? ' dlg-wide' : ''}${opts.className ? ` ${opts.className}` : ''}`,
      'aria-labelledby': titleId,
      'aria-describedby': opts.describedBy,
    },
    h('header', { class: 'dlg-head' }, h('h2', { id: titleId, class: 'dlg-title' }, opts.title), close),
    h('div', { class: 'dlg-body' }, ...opts.body),
    opts.actions ? h('footer', { class: 'dlg-foot' }, ...opts.actions) : null,
  );
  close.addEventListener('click', () => dlg.close());
  // Click on the backdrop closes.
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) {
      const r = dlg.getBoundingClientRect();
      const ev = e as MouseEvent;
      const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
      if (!inside) dlg.close();
    }
  });
  // Keep Tab inside the dialog (showModal makes the page inert, but Tab could
  // still leave to the browser UI).
  dlg.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [
      ...dlg.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((el) => el.offsetParent !== null);
    const first = f[0];
    const last = f[f.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
  dlg.addEventListener('close', () => {
    dlg.remove();
    // The opener may be gone or hidden (e.g. the landing page was replaced
    // meanwhile, or the invitation that opened it was answered).
    if (opener?.isConnected) opener.focus();
    if (document.activeElement !== opener) document.getElementById('main')?.focus();
  });
  document.body.append(dlg);
  dlg.showModal();
  // Focus the first focusable element in the body for screen readers to start at the content.
  close.focus();
  return dlg;
}

export function openHelp(topic: string): void {
  const t = HELP[topic];
  if (!t) return;
  openDialog({ title: t.title, body: t.body() });
}

/** A small square "?" button that opens an explanation. */
export function helpButton(topic: string, label?: string): HTMLButtonElement {
  const t = HELP[topic];
  return h(
    'button',
    {
      type: 'button',
      class: 'help',
      'aria-label': `Explain: ${label ?? t?.title ?? topic}`,
      'aria-haspopup': 'dialog',
      onclick: () => openHelp(topic),
    },
    '?',
  );
}
