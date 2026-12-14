// Anonymous end-to-end encrypted chat.
//
// Every message and name is encrypted in the browser with the room key before
// it is sent; the server only relays ciphertext. The key comes from the invite
// link's #fragment, a six-digit code, or (for the chat that comes with a
// transfer) is derived from the transfer key on both devices.

import { api, explain } from './api.js';
import { MAX_NAME, cleanName, colorFor, getMyName, initials, setMyName } from './names.js';
import { loadQr, qrSvg } from './qr.js';
import { receiveCard } from './receive.js';
import { adSlot } from './ads.js';
import { generateCode, sealKeyWithCode } from './shared/code.js';
import {
  decryptMessage,
  encryptMessage,
  fromB64url,
  generateFileKey,
  importFileKey,
  randomBytes,
  toB64url,
} from './shared/crypto.js';
import { SignalClient } from './signal.js';
import { copyText, formatCountdown, h, icon, sleep, toast } from './ui.js';

const MAX_TEXT = 4000;
const TYPING_SEND_MS = 2500;
const TYPING_SHOW_MS = 4000;
const OWNER_KEY = 'quickdrop:chat-owners:v1';

const ERRORS = {
  room_full: 'This chat is full.',
  chat_full: 'Too many chats are open right now. Try again in a little while.',
  chat_disabled: 'Chat isn’t available on this server.',
  too_many_rooms: 'You have too many chats open in this browser.',
};

function timeLabel(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function loadOwners() {
  try {
    return JSON.parse(localStorage.getItem(OWNER_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function saveOwner(roomId, token) {
  try {
    const owners = loadOwners();
    owners[roomId] = token;
    const recent = Object.entries(owners).slice(-20);
    localStorage.setItem(OWNER_KEY, JSON.stringify(Object.fromEntries(recent)));
  } catch {
    // ignore: only needed to make new invite codes later
  }
}

// The chat window. Used full-page (/c/:id) and inside the transfer chat drawer.
export function createChatPanel({
  roomId,
  rawKey,
  title = 'Anonymous chat',
  headerActions = [],
  onUnread,
  aloneText = 'You’re the first one here. Invite someone to start chatting.',
}) {
  const memberId = toB64url(randomBytes(12));
  let myName = getMyName();
  let key = null;
  let sig = null;
  let destroyed = false;
  let visible = true;
  let unread = 0;
  let joinedOnce = false;
  let lastTypingSent = 0;
  let inbox = Promise.resolve();
  let undecryptable = false;
  const present = new Set();
  const announced = new Set(); // members whose "joined" we still want to show
  const names = new Map();
  const seen = new Map(); // message id -> element
  const typing = new Map(); // member -> timeout

  const countEl = h('span', { class: 'chat-count' });
  const statusEl = h('div', { class: 'chat-status', role: 'status' });
  const emptyEl = h(
    'li',
    { class: 'chat-empty' },
    icon('lock'),
    h('span', null, 'Messages are end-to-end encrypted. Only people in this chat can read them.'),
  );
  const list = h('ol', { class: 'chat-list', 'aria-label': 'Messages', 'aria-live': 'polite' }, emptyEl);
  const typingEl = h('div', { class: 'chat-typing', 'aria-live': 'polite' });
  const input = h('textarea', {
    class: 'chat-input',
    rows: 1,
    maxLength: MAX_TEXT,
    placeholder: 'Message',
    'aria-label': 'Message',
    enterkeyhint: 'send',
    'data-testid': 'chat-input',
  });
  const sendBtn = h('button', { class: 'chat-send', type: 'submit', 'aria-label': 'Send', disabled: true }, icon('send'));
  const form = h(
    'form',
    {
      class: 'chat-composer',
      onsubmit: (e) => {
        e.preventDefault();
        submit();
      },
    },
    input,
    sendBtn,
  );
  const meName = h('strong', null, myName);
  const meLine = h(
    'div',
    { class: 'chat-me' },
    h('span', null, 'You appear as ', meName),
    h('button', { class: 'link-btn', type: 'button', onclick: () => rename() }, 'Change'),
  );
  const el = h(
    'section',
    { class: 'chat', 'aria-label': title },
    h(
      'header',
      { class: 'chat-head' },
      h(
        'div',
        { class: 'chat-title' },
        h('h2', null, title),
        h('p', { class: 'chat-sub' }, h('span', { class: 'chat-lock' }, icon('lock'), 'End-to-end encrypted'), countEl),
      ),
      h('div', { class: 'chat-actions' }, ...headerActions),
    ),
    statusEl,
    list,
    typingEl,
    form,
    meLine,
  );

  const setStatus = (text) => {
    statusEl.textContent = text;
    statusEl.hidden = !text;
  };
  setStatus('Connecting…');

  const updateCount = () => {
    const n = present.size;
    countEl.textContent = n ? ` · ${n} ${n === 1 ? 'person' : 'people'} here` : '';
  };

  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  const scrollDown = () => {
    list.scrollTop = list.scrollHeight;
  };

  function addSystem(text) {
    const stick = nearBottom();
    emptyEl.remove();
    list.append(h('li', { class: 'chat-system' }, text));
    if (stick) scrollDown();
  }

  function addMessage({ id, from, ts, name, text, pending = false }) {
    const stick = nearBottom() || from === memberId;
    emptyEl.remove();
    const mine = from === memberId;
    const prev = list.lastElementChild;
    const grouped = prev?.dataset.from === from && ts - Number(prev.dataset.ts) < 5 * 60_000;
    const avatar = !mine && !grouped ? h('span', { class: 'chat-avatar', 'aria-hidden': 'true' }, initials(name)) : null;
    if (avatar) avatar.style.background = colorFor(from);
    const nameEl = !mine && !grouped ? h('span', { class: 'chat-name' }, name) : null;
    if (nameEl) nameEl.style.color = colorFor(from);
    const item = h(
      'li',
      {
        class: `chat-msg ${mine ? 'mine' : 'theirs'}${grouped ? ' grouped' : ''}${pending ? ' pending' : ''}`,
        dataset: { from, ts: String(ts), id },
      },
      avatar,
      h(
        'div',
        { class: 'chat-bubble' },
        nameEl,
        h('p', { class: 'chat-text' }, text),
        h('time', { class: 'chat-time', datetime: new Date(ts).toISOString() }, timeLabel(ts)),
      ),
    );
    list.append(item);
    if (stick) scrollDown();
    return item;
  }

  function renderTyping() {
    const who = [...typing.keys()].map((m) => names.get(m) || 'Someone');
    typingEl.textContent =
      who.length === 0
        ? ''
        : who.length === 1
          ? `${who[0]} is typing…`
          : who.length === 2
            ? `${who[0]} and ${who[1]} are typing…`
            : 'Several people are typing…';
  }

  function stopTyping(member) {
    clearTimeout(typing.get(member));
    if (typing.delete(member)) renderTyping();
  }

  async function sendSignal(payload) {
    if (!sig?.open || !key) return;
    sig.send({ t: 'chat-signal', room: roomId, data: await encryptMessage(key, payload) });
  }

  async function handleMessage({ id, from, data, ts }) {
    const existing = seen.get(id);
    if (existing) {
      existing.classList.remove('pending');
      return;
    }
    let payload;
    try {
      payload = await decryptMessage(key, data);
    } catch {
      if (!undecryptable) addSystem('A message couldn’t be decrypted and was hidden.');
      undecryptable = true;
      return;
    }
    if (payload?.type !== 'text' || typeof payload.text !== 'string') return;
    const name = cleanName(payload.name) || 'Someone';
    if (!names.has(from)) names.set(from, name);
    seen.set(id, addMessage({ id, from, ts, name, text: payload.text.slice(0, MAX_TEXT) }));
    stopTyping(from);
    if (from !== memberId && !visible) {
      unread++;
      onUnread?.(unread);
    }
  }

  async function handleSignal({ from, data }) {
    let payload;
    try {
      payload = await decryptMessage(key, data);
    } catch {
      return;
    }
    if (payload?.type === 'profile') {
      const name = cleanName(payload.name) || 'Someone';
      const before = names.get(from);
      names.set(from, name);
      if (announced.delete(from)) addSystem(`${name} joined`);
      else if (before && before !== name) addSystem(`${before} is now ${name}`);
    } else if (payload?.type === 'typing') {
      clearTimeout(typing.get(from));
      typing.set(from, setTimeout(() => stopTyping(from), TYPING_SHOW_MS));
      renderTyping();
    }
  }

  function onJoined(m) {
    if (m.room !== roomId) return;
    setStatus('');
    present.clear();
    for (const member of m.members) present.add(member);
    updateCount();
    input.disabled = false;
    const history = [...m.history].sort((a, b) => a.ts - b.ts);
    for (const entry of history) inbox = inbox.then(() => handleMessage(entry));
    inbox = inbox.then(() => {
      if (!joinedOnce) {
        const others = present.size - 1;
        addSystem(
          others > 0
            ? `You joined. ${others} ${others === 1 ? 'other person is' : 'others are'} here.`
            : aloneText,
        );
      }
      joinedOnce = true;
    });
    sendSignal({ type: 'profile', name: myName });
  }

  function onPresence(m) {
    if (m.room !== roomId) return;
    if (m.event === 'join') {
      present.add(m.member);
      announced.add(m.member);
      sendSignal({ type: 'profile', name: myName });
    } else {
      present.delete(m.member);
      announced.delete(m.member);
      stopTyping(m.member);
      if (names.has(m.member)) addSystem(`${names.get(m.member)} left`);
    }
    updateCount();
  }

  function onError(m) {
    if (m.room && m.room !== roomId) return;
    if (m.code === 'rate_limited') toast('Slow down a little', 'error');
    else if (m.code === 'too_large') toast('That message is too long', 'error');
    else if (ERRORS[m.code]) {
      setStatus(ERRORS[m.code]);
      input.disabled = true;
    }
  }

  async function submit() {
    const text = input.value.trim();
    if (!text || !key) return;
    if (!sig?.open) {
      toast('Not connected yet. Try again in a moment.', 'error');
      return;
    }
    const id = toB64url(randomBytes(12));
    const ts = Date.now();
    const data = await encryptMessage(key, { v: 1, type: 'text', name: myName, text, sentAt: ts });
    sig.send({ t: 'chat-send', room: roomId, id, data });
    seen.set(id, addMessage({ id, from: memberId, ts, name: myName, text, pending: true }));
    input.value = '';
    autosize();
    sendBtn.disabled = true;
    lastTypingSent = 0;
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }

  input.addEventListener('input', () => {
    autosize();
    sendBtn.disabled = !input.value.trim();
    const now = Date.now();
    if (input.value.trim() && now - lastTypingSent > TYPING_SEND_MS) {
      lastTypingSent = now;
      sendSignal({ type: 'typing' });
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });

  function rename() {
    const next = cleanName(prompt(`Your name in chats (up to ${MAX_NAME} characters)`, myName));
    if (!next || next === myName) return;
    myName = next;
    setMyName(next);
    meName.textContent = next;
    sendSignal({ type: 'profile', name: next });
    addSystem(`You’re now ${next}`);
  }

  async function connect() {
    try {
      key = await importFileKey(rawKey);
    } catch {
      setStatus('This chat link is damaged. Ask for a new invite.');
      input.disabled = true;
      return;
    }
    let delay = 1000;
    while (!destroyed) {
      try {
        if (joinedOnce) setStatus('Reconnecting…');
        const s = new SignalClient();
        await s.connect();
        if (destroyed) {
          s.close();
          return;
        }
        sig = s;
        s.on('chat-joined', onJoined);
        s.on('chat-msg', (m) => {
          if (m.room === roomId) inbox = inbox.then(() => handleMessage(m));
        });
        s.on('chat-signal', (m) => {
          if (m.room === roomId) handleSignal(m);
        });
        s.on('chat-presence', onPresence);
        s.on('chat-error', onError);
        const closed = s.once('close');
        s.send({ t: 'chat-join', room: roomId, member: memberId });
        delay = 1000;
        await closed;
        sig = null;
        if (destroyed) return;
        present.clear();
        updateCount();
        setStatus('Reconnecting…');
      } catch {
        if (destroyed) return;
        setStatus('Can’t reach the server. Retrying…');
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 15_000);
    }
  }

  return {
    el,
    connect,
    focus: () => input.focus(),
    setVisible(value) {
      visible = value;
      if (value) {
        unread = 0;
        onUnread?.(0);
        requestAnimationFrame(scrollDown);
      }
    },
    destroy() {
      destroyed = true;
      for (const timer of typing.values()) clearTimeout(timer);
      try {
        sig?.send({ t: 'chat-leave', room: roomId });
      } catch {
        // ignore
      }
      sig?.close();
    },
  };
}

// Floating chat button + drawer for the chat that comes with a transfer.
export function chatDock({ roomId, rawKey, title, aloneText }) {
  const badge = h('span', { class: 'chat-fab-badge', hidden: true });
  const fab = h(
    'button',
    { class: 'chat-fab', type: 'button', 'aria-label': title, 'data-testid': 'chat-fab', onclick: () => open() },
    icon('chat'),
    h('span', null, 'Chat'),
    badge,
  );
  const closeBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close chat', onclick: () => close() }, icon('x'));
  const panel = createChatPanel({
    roomId,
    rawKey,
    title,
    aloneText,
    headerActions: [closeBtn],
    onUnread: (n) => {
      badge.hidden = !n;
      badge.textContent = n > 9 ? '9+' : String(n);
    },
  });
  panel.setVisible(false);
  const drawer = h('div', { class: 'chat-drawer', role: 'dialog', 'aria-label': title, hidden: true }, panel.el);
  const el = h('div', { class: 'chat-dock' }, fab, drawer);
  const onKey = (e) => {
    if (e.key === 'Escape' && !drawer.hidden) close();
  };
  document.addEventListener('keydown', onKey);

  function open() {
    drawer.hidden = false;
    fab.hidden = true;
    panel.setVisible(true);
    panel.focus();
  }
  function close() {
    drawer.hidden = true;
    fab.hidden = false;
    panel.setVisible(false);
  }

  panel.connect();
  return {
    el,
    destroy() {
      document.removeEventListener('keydown', onKey);
      panel.destroy();
      el.remove();
    },
  };
}

// QR code, six-digit code and link for inviting people into a chat room.
function invitePanel({ roomId, link, rawKey, owner }) {
  const cleanups = [];
  const codeBlock = h('div', { class: 'invite-code' });
  let code = owner?.code || null;
  let codeExpiresAt = owner?.codeExpiresAt || 0;

  function renderCode() {
    if (!owner?.token) {
      codeBlock.replaceChildren();
      return;
    }
    const active = code && codeExpiresAt > Date.now();
    codeBlock.replaceChildren(
      h('div', { class: 'label' }, 'Or type this code'),
      active
        ? h(
          'div',
          { class: 'code-row' },
          h('div', { class: 'code-value code-value-sm', 'data-testid': 'chat-code' }, h('span', null, code.slice(0, 3)), h('span', null, code.slice(3))),
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Copy code', onclick: () => copyText(code, 'Code copied') }, icon('copy')),
        )
        : h('p', { class: 'muted' }, 'No active code.'),
      h(
        'div',
        { class: 'code-line' },
        active ? h('span', { class: 'code-meta' }, `Expires in ${formatCountdown(codeExpiresAt - Date.now())}`) : null,
        h('button', { class: 'link-btn', type: 'button', onclick: () => newCode() }, icon('refresh'), active ? 'New code' : 'Make a code'),
      ),
    );
  }

  async function newCode() {
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = generateCode();
      try {
        const res = await api.newChatCode(roomId, owner.token, await sealKeyWithCode(next, rawKey));
        code = next;
        codeExpiresAt = res.codeExpiresAt;
        renderCode();
        return;
      } catch (err) {
        if (err.code !== 'code_taken') {
          toast(err.status === 404 ? 'This chat has ended. Start a new one.' : explain(err), 'error');
          return;
        }
      }
    }
  }

  renderCode();
  const ticker = setInterval(renderCode, 1000);
  cleanups.push(() => clearInterval(ticker));

  const shareBtn = navigator.share
    ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => navigator.share({ title: 'Join my chat', url: link }).catch(() => {}) }, icon('share'), 'Share')
    : null;
  const qrHolder = h('div', { class: 'qr-box qr-box-sm' });
  loadQr().then(() => qrHolder.append(qrSvg(link, 'QR code to join this chat')));
  const el = h(
    'section',
    { class: 'card invite-card', 'aria-label': 'Invite people' },
    h('div', { class: 'card-head' }, h('h2', null, 'Invite people'), h('span', { class: 'chip' }, 'QR · code · link')),
    qrHolder,
    h('p', { class: 'qr-caption' }, icon('phone'), 'Scan with a phone camera to join'),
    codeBlock,
    h('div', { class: 'label' }, 'Or share the link'),
    h(
      'div',
      { class: 'link-row' },
      h('input', { class: 'link-input', readOnly: true, value: link, 'aria-label': 'Chat link', onfocus: (e) => e.target.select() }),
      h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => copyText(link, 'Link copied') }, icon('copy'), 'Copy'),
      shareBtn,
    ),
    h('p', { class: 'hint' }, icon('lock'), 'Anyone with the link, QR or code can read this chat. Share it only with people you trust.'),
  );
  return { el, destroy: () => cleanups.forEach((fn) => fn()) };
}

export function renderChatHome(root, app) {
  const startBtn = h('button', { class: 'btn btn-primary btn-lg btn-block', type: 'button', 'data-testid': 'start-chat', onclick: () => start() }, icon('chat'), h('span', null, 'Start a new chat'));

  async function start() {
    startBtn.disabled = true;
    try {
      const rawKey = generateFileKey();
      let created;
      let code;
      for (let attempt = 0; ; attempt++) {
        code = generateCode();
        try {
          created = await api.createChat(await sealKeyWithCode(code, rawKey));
          break;
        } catch (err) {
          if (err.code !== 'code_taken' || attempt >= 4) throw err;
        }
      }
      saveOwner(created.id, created.ownerToken);
      app.pendingChat = { id: created.id, code, codeExpiresAt: created.codeExpiresAt };
      app.navigate(`/c/${created.id}#${toB64url(rawKey)}`);
    } catch (err) {
      toast(explain(err), 'error');
      startBtn.disabled = false;
    }
  }

  const point = (iconName, text) => h('li', null, icon(iconName), h('span', null, text));
  root.append(
    h(
      'section',
      { class: 'hero hero-small' },
      h('h1', null, 'Anonymous ', h('span', { class: 'grad-text' }, 'chat')),
      h('p', { class: 'lede' }, 'Private group chat with no account and no phone number. Invite people with a QR code, a 6-digit code or a link.'),
    ),
    h(
      'div',
      { class: 'work-area' },
      h(
        'section',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', null, 'Start a chat'), h('span', { class: 'chip' }, 'Free')),
        h(
          'ul',
          { class: 'points' },
          point('lock', 'End-to-end encrypted: the server only ever sees scrambled text.'),
          point('user', `No sign-up. You get a random name like “${getMyName()}”, which you can change.`),
          point('refresh', 'Nothing is saved. The chat disappears when everyone has left.'),
        ),
        startBtn,
      ),
      receiveCard(app, {
        compact: true,
        title: 'Join a chat',
        subtitle: 'Enter the 6-digit code from the person who invited you.',
      }),
    ),
    adSlot(app, 'chat-home'),
  );
  return {};
}

export function renderChatRoom(root, app, { id }) {
  let rawKey;
  try {
    rawKey = fromB64url(location.hash.slice(1));
    if (rawKey.length !== 32) throw new Error('bad key');
  } catch {
    root.append(
      h(
        'section',
        { class: 'card narrow center-card' },
        h('div', { class: 'status-icon status-error status-icon-lg' }, icon('x')),
        h('h2', null, 'This chat link is incomplete'),
        h('p', { class: 'muted' }, 'The part after the “#” is missing. Ask for the link again, or use the 6-digit code.'),
        h('div', { class: 'actions-row' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: () => app.navigate('/chat') }, 'Go to chat')),
      ),
    );
    return {};
  }

  const link = `${location.origin}/c/${id}#${location.hash.slice(1)}`;
  const pending = app.pendingChat?.id === id ? app.pendingChat : null;
  app.pendingChat = null;
  const owner = loadOwners()[id] ? { token: loadOwners()[id], code: pending?.code, codeExpiresAt: pending?.codeExpiresAt } : null;
  const invite = invitePanel({ roomId: id, link, rawKey, owner });
  invite.el.hidden = !pending;

  const inviteBtn = h(
    'button',
    {
      class: 'btn btn-secondary btn-sm',
      type: 'button',
      'aria-expanded': String(!invite.el.hidden),
      onclick: () => {
        invite.el.hidden = !invite.el.hidden;
        inviteBtn.setAttribute('aria-expanded', String(!invite.el.hidden));
        if (!invite.el.hidden) invite.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      },
    },
    icon('qr'),
    'Invite',
  );
  const leaveBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => app.navigate('/chat') }, 'Leave');
  const panel = createChatPanel({ roomId: id, rawKey, title: 'Anonymous chat', headerActions: [inviteBtn, leaveBtn] });
  root.append(h('div', { class: 'chat-page' }, panel.el, invite.el));
  panel.connect();
  return {
    teardown() {
      panel.destroy();
      invite.destroy();
    },
  };
}
