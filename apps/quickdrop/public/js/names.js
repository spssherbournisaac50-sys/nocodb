// Anonymous chat identities: a random friendly name per browser, editable, kept
// only in this browser. Names are sent inside encrypted messages, never in clear.

const ADJECTIVES = [
  'Amber', 'Blue', 'Bright', 'Calm', 'Clever', 'Coral', 'Cosmic', 'Crimson', 'Daring', 'Gentle',
  'Golden', 'Happy', 'Jade', 'Jolly', 'Lucky', 'Lunar', 'Mellow', 'Misty', 'Noble', 'Olive',
  'Quiet', 'Rapid', 'Rosy', 'Silver', 'Sunny', 'Swift', 'Teal', 'Velvet', 'Witty', 'Zesty',
];
const ANIMALS = [
  'Badger', 'Bear', 'Beaver', 'Crane', 'Dolphin', 'Eagle', 'Falcon', 'Fox', 'Gecko', 'Heron',
  'Koala', 'Lemur', 'Lynx', 'Moose', 'Otter', 'Owl', 'Panda', 'Penguin', 'Puffin', 'Quokka',
  'Rabbit', 'Raven', 'Robin', 'Seal', 'Sparrow', 'Swan', 'Tiger', 'Turtle', 'Whale', 'Wolf',
];

const KEY = 'quickdrop:chat-name:v1';
export const MAX_NAME = 24;

function pick(list) {
  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  return list[n[0] % list.length];
}

export function randomName() {
  return `${pick(ADJECTIVES)} ${pick(ANIMALS)}`;
}

export function cleanName(name) {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
}

export function getMyName() {
  try {
    const saved = cleanName(localStorage.getItem(KEY));
    if (saved) return saved;
  } catch {
    // storage blocked: use a fresh name for this visit
  }
  const name = randomName();
  setMyName(name);
  return name;
}

export function setMyName(name) {
  try {
    localStorage.setItem(KEY, cleanName(name));
  } catch {
    // ignore
  }
}

// A stable colour per member id, for avatars.
export function colorFor(id) {
  let hash = 0;
  for (const ch of String(id)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 62% 52%)`;
}

export function initials(name) {
  const parts = cleanName(name).split(' ').filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}
