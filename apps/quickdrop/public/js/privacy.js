import { h } from './ui.js';

const UPDATED = '2026-12-10';

export function renderPrivacy(root, app) {
  const { appName, ads, accountsEnabled, chatEnabled, contactEmail } = app.config;
  const section = (title, ...body) => h('section', { class: 'policy-section' }, h('h2', null, title), ...body);
  const list = (...items) => h('ul', null, ...items.filter(Boolean).map((item) => h('li', null, item)));

  root.append(
    h(
      'article',
      { class: 'card narrow policy' },
      h('h1', null, 'Privacy'),
      h('p', { class: 'muted' }, `Last updated ${UPDATED}`),
      section(
        'The short version',
        h(
          'p',
          null,
          `${appName} encrypts your files, text${chatEnabled ? ', chat messages and chat names' : ''} on your device before they leave it. The key travels in the QR code, link or 6-digit code, so we can't read what you send. You don't need an account.`,
        ),
      ),
      section(
        'What our server handles',
        list(
          'Live transfers: connection details to link the two devices. If a direct connection fails, the encrypted data passes through the server without being stored.',
          'Upload transfers (where offered): encrypted file pieces, kept only until they are downloaded or expire.',
          chatEnabled ? 'Chat: encrypted messages, kept in memory only and deleted 30 minutes after everyone leaves.' : null,
          'IP addresses, used briefly in memory to prevent abuse (for example, limiting wrong code guesses). Our hosting provider may also keep them in short-term logs.',
          'A short device description such as “iPhone · Safari”, shown to the sender so they know who connected.',
        ),
      ),
      section(
        'Stored on your device',
        h(
          'p',
          null,
          'This browser keeps a list of transfers you sent (so you can cancel or re-share them) and your chat name. Clear them any time by clearing this site’s data in your browser.',
        ),
      ),
      accountsEnabled
        ? section(
          'Optional accounts',
          h(
            'p',
            null,
            'If you create an account, we store your email address and a scrambled (hashed) password, plus which transfers you sent. File names and contents stay encrypted.',
          ),
        )
        : null,
      ads
        ? section(
          'Advertising',
          h(
            'p',
            null,
            `${appName} is free because it shows ads from a third-party ad network. Ads load in a sealed frame that can’t see the page, your files, messages, codes or encryption keys. Ads never appear inside chats or while a transfer is running.`,
          ),
          h(
            'p',
            null,
            'To show and measure ads, the ad network may receive technical information such as your IP address, browser type and approximate location, under its own privacy policy. You can limit ad tracking in your browser or device settings.',
          ),
        )
        : null,
      section('Children', h('p', null, `${appName} is not directed at children under 13.`)),
      contactEmail
        ? section('Contact', h('p', null, 'Questions about privacy: ', h('a', { href: `mailto:${contactEmail}` }, contactEmail)))
        : null,
    ),
  );
  return {};
}
