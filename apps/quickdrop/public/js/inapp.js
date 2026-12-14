// Built-in browsers inside social apps often can't save downloads or use the
// camera. Tell people opening a shared link there to switch to their browser.
import { h, icon } from './ui.js';

const APPS = [
  [/Instagram/i, 'Instagram'],
  [/FBAN|FBAV|FB_IAB|FBIOS/i, 'Facebook'],
  [/Snapchat/i, 'Snapchat'],
  [/LinkedInApp/i, 'LinkedIn'],
  [/musical_ly|BytedanceWebview|TikTok/i, 'TikTok'],
  [/\bLine\//i, 'LINE'],
];

export function inAppBrowserName(userAgent = navigator.userAgent) {
  for (const [pattern, name] of APPS) if (pattern.test(userAgent)) return name;
  return null;
}

export function inAppNotice(appName) {
  const name = inAppBrowserName();
  if (!name) return null;
  return h(
    'div',
    { class: 'inapp-note', role: 'note' },
    icon('globe'),
    h(
      'span',
      null,
      `You’re in ${name}’s built-in browser, which may not save files or open the camera. Tap `,
      h('strong', null, '⋯'),
      ' or ',
      h('strong', null, '⋮'),
      ' and choose ',
      h('strong', null, 'Open in browser'),
      ` to use ${appName} fully.`,
    ),
  );
}
