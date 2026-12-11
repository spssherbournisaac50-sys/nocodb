import { h } from './ui.js';

const UPDATED = '2026-12-11';

export function renderTerms(root, app) {
  const { appName, contactEmail } = app.config;
  const section = (title, ...body) => h('section', { class: 'policy-section' }, h('h2', null, title), ...body);
  const list = (...items) => h('ul', null, ...items.map((item) => h('li', null, item)));

  root.append(
    h(
      'article',
      { class: 'card narrow policy' },
      h('h1', null, 'Terms of use'),
      h('p', { class: 'muted' }, `Last updated ${UPDATED}`),
      section(
        'Using ' + appName,
        h('p', null, `${appName} is a free service for sending files, text and messages between devices. By using it you agree to these terms.`),
      ),
      section(
        'Acceptable use',
        h('p', null, 'You are responsible for what you send. Don’t use the service to:'),
        list(
          'share anything illegal, including child sexual abuse material, content that infringes copyright, or stolen data;',
          'send malware, phishing links or spam;',
          'harass, threaten or exploit anyone;',
          'disrupt the service, for example by flooding it or trying to guess other people’s codes.',
        ),
        h(
          'p',
          null,
          'Because files and messages are end-to-end encrypted, we can’t see what you send. We may block links, codes, chats or IP addresses that are reported or detected as abusive, and we cooperate with lawful requests to the extent we can.',
        ),
      ),
      section(
        'No guarantees',
        h(
          'p',
          null,
          `${appName} is provided “as is”, without warranties. Transfers can fail and links expire, so keep your own copies of anything important. We aren’t liable for lost data or for indirect damages, to the extent the law allows.`,
        ),
      ),
      section(
        'Changes',
        h('p', null, 'We may update the service or these terms. If you keep using it after a change, you accept the updated terms.'),
      ),
      contactEmail
        ? section('Contact', h('p', null, 'Report abuse or ask a question: ', h('a', { href: `mailto:${contactEmail}` }, contactEmail)))
        : null,
    ),
  );
  return {};
}
