// "Install app" support. Android/desktop Chrome and Edge offer a real install
// prompt; on iPhone and iPad we explain Safari's "Add to Home Screen".
import { inAppBrowserName } from './inapp.js';
import { h, icon } from './ui.js';

let deferred = null;
const buttons = new Set();
export const isIos =
  /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = () =>
  window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

// Whether this browser could ever offer installing (used to reserve space).
export function installPossible() {
  return !installed() && !inAppBrowserName() && (isIos || 'BeforeInstallPromptEvent' in window);
}

function refresh() {
  const show = !installed() && (Boolean(deferred) || isIos);
  for (const button of buttons) button.hidden = !show;
}

export function initInstall(appName) {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferred = event;
    refresh();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    refresh();
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  installButton.appName = appName;
}

function iosSheet(appName) {
  const close = () => sheet.remove();
  const sheet = h(
    'div',
    { class: 'sheet-backdrop', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Install ${appName}`, onclick: (e) => e.target === sheet && close() },
    h(
      'div',
      { class: 'sheet' },
      h('h2', null, `Install ${appName}`),
      h(
        'ol',
        { class: 'sheet-steps' },
        h('li', null, 'Open this page in ', h('strong', null, 'Safari'), '.'),
        h('li', null, 'Tap the ', h('strong', null, 'Share'), ' button (the square with an arrow).'),
        h('li', null, 'Choose ', h('strong', null, 'Add to Home Screen'), ', then ', h('strong', null, 'Add'), '.'),
      ),
      h('button', { class: 'btn btn-primary btn-block', type: 'button', onclick: close }, 'Got it'),
    ),
  );
  document.body.append(sheet);
  sheet.querySelector('button').focus();
}

export function installButton(className = 'btn btn-secondary') {
  const button = h(
    'button',
    {
      class: className,
      type: 'button',
      hidden: true,
      onclick: async () => {
        if (deferred) {
          const prompt = deferred;
          deferred = null;
          await prompt.prompt();
          await prompt.userChoice.catch(() => {});
          refresh();
        } else if (isIos) {
          iosSheet(installButton.appName);
        }
      },
    },
    icon('phone'),
    'Install app',
  );
  buttons.add(button);
  refresh();
  return button;
}
