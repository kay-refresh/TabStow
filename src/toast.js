import { h } from './dom.js';

let host = null;
let timer = null;

function ensureHost() {
  if (!host || !host.isConnected) {
    host = h('div', { class: 'toast-host', role: 'status', 'aria-live': 'polite' });
    document.body.append(host);
  }
  return host;
}

export function hideToast() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (host) host.replaceChildren();
}

export function showToast({ message, type = 'info', actionLabel = '', onAction = null, duration = 5000 }) {
  const container = ensureHost();
  hideToast();

  const progress = h('span', { class: 'toast__progress' });
  if (duration > 0) progress.style.animationDuration = `${duration}ms`;

  const el = h(
    'div',
    { class: `toast toast--${type}` },
    h('span', { class: 'toast__msg' }, message),
    actionLabel
      ? h(
          'button',
          {
            class: 'toast__action',
            type: 'button',
            onClick: async () => {
              hideToast();
              try {
                await onAction?.();
              } catch (err) {
                console.error('[CustomTabsRecord] toast action failed', err);
                showToast({ message: `操作失败：${err.message}`, type: 'error', duration: 6000 });
              }
            },
          },
          actionLabel,
        )
      : null,
    progress,
  );

  container.append(el);

  if (duration > 0) {
    timer = setTimeout(hideToast, duration);
  }
}
