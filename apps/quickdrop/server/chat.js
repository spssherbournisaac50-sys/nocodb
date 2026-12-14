import { codeTaken, isLookup, validateCodePayload } from './codes.js';
import { HttpError, hashToken, randomToken, safeEqualHex } from './http.js';
import { RateLimiter } from './rate-limit.js';

// Anonymous, end-to-end encrypted chat rooms.
//
// The server only relays opaque ciphertext: names and messages are encrypted in
// the browser with a room key that travels in the invite link's #fragment (or is
// unwrapped with the six-digit code). Rooms live in memory only. Nothing is
// written to disk, and a room disappears a while after its last member leaves.

const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
const MEMBER_ID = /^[A-Za-z0-9_-]{16}$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{16}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_MESSAGE_CHARS = 16 * 1024; // encrypted, base64url
const MAX_SIGNAL_CHARS = 2 * 1024;
const HISTORY_MESSAGES = 100;
const HISTORY_CHARS = 512 * 1024;
const MAX_ROOMS_PER_SOCKET = 4;
// Rooms nobody has used (no second person, no message) are dropped quickly
// once empty, so they can't pile up.
const UNUSED_ROOM_MS = 2 * 60_000;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX = 40;

const OPEN = 1;
function send(ws, message) {
  if (ws && ws.readyState === OPEN) ws.send(JSON.stringify(message));
}

export class ChatHub {
  constructor({ config, transfers }) {
    this.config = config;
    this.transfers = transfers; // for the shared code namespace
    this.rooms = new Map(); // id -> room
    this.codes = new Map(); // lookup -> room id
    this.newRooms = new RateLimiter({ windowMs: 3600_000, max: config.chat.roomsPerHourPerIp });
  }

  get maxRooms() {
    return this.config.chat.maxRooms;
  }

  get maxMembers() {
    return this.config.chat.maxMembers;
  }

  #newRoom(id, ownerHash = null) {
    if (this.rooms.size >= this.maxRooms) {
      throw new HttpError(503, 'chat_full', 'Too many chats are open right now. Try again in a little while.');
    }
    const room = {
      id,
      ownerHash,
      members: new Map(), // member id -> ws
      history: [],
      historyChars: 0,
      code: null,
      used: false,
      emptySince: Date.now(),
    };
    this.rooms.set(id, room);
    return room;
  }

  // True while a chat room's invite code uses this lookup (checked by transfers).
  hasActiveCode(lookup) {
    const id = this.codes.get(lookup);
    const room = id && this.rooms.get(id);
    return Boolean(room?.code && room.code.lookup === lookup && room.code.expiresAt > Date.now());
  }

  #setCode(room, payload) {
    const code = validateCodePayload(payload, true);
    const owner = this.codes.get(code.lookup);
    if ((owner && owner !== room.id && this.hasActiveCode(code.lookup)) || this.transfers.hasActiveCode(code.lookup)) {
      throw codeTaken();
    }
    if (room.code) this.codes.delete(room.code.lookup);
    room.code = { ...code, expiresAt: Date.now() + this.config.codeTtlMinutes * 60_000 };
    this.codes.set(code.lookup, room.id);
    return room.code.expiresAt;
  }

  // POST /api/chats: a room with an invite code. The creator keeps ownerToken
  // so they can issue a new code later.
  create(body) {
    if (!this.config.chat.enabled) throw new HttpError(404, 'chat_disabled', 'Chat is not available on this server');
    validateCodePayload(body?.code, true);
    const ownerToken = randomToken(32);
    const room = this.#newRoom(randomToken(16), hashToken(ownerToken));
    try {
      const codeExpiresAt = this.#setCode(room, body.code);
      return { id: room.id, ownerToken, codeExpiresAt };
    } catch (err) {
      this.rooms.delete(room.id);
      throw err;
    }
  }

  newCode(id, ownerToken, payload) {
    const room = ROOM_ID.test(id) ? this.rooms.get(id) : null;
    if (!room) throw new HttpError(404, 'not_found', 'This chat has ended');
    if (!room.ownerHash || !ownerToken || !safeEqualHex(hashToken(ownerToken), room.ownerHash)) {
      throw new HttpError(403, 'forbidden', 'Only the person who started this chat can make a new code');
    }
    return { codeExpiresAt: this.#setCode(room, payload) };
  }

  // Codes stay valid for several joins (it's a group invite) until they expire.
  claim(lookup) {
    if (!isLookup(lookup)) return null;
    const id = this.codes.get(lookup);
    const room = id && this.rooms.get(id);
    if (!room?.code || room.code.lookup !== lookup || room.code.expiresAt <= Date.now()) return null;
    if (room.members.size >= this.maxMembers) throw new HttpError(409, 'room_full', 'This chat is full');
    const { salt, wrapped, iterations } = room.code;
    return { kind: 'chat', id: room.id, salt, wrapped, iterations };
  }

  // ---- WebSocket messages (routed here by SignalingHub) ----

  handle(ws, msg) {
    if (!this.config.chat.enabled) return send(ws, { t: 'chat-error', room: msg.room, code: 'chat_disabled' });
    if (!this.#rateOk(ws)) return send(ws, { t: 'chat-error', room: msg.room, code: 'rate_limited' });
    switch (msg.t) {
      case 'chat-join':
        return this.#join(ws, msg);
      case 'chat-send':
        return this.#send(ws, msg);
      case 'chat-signal':
        return this.#signal(ws, msg);
      case 'chat-leave':
        return this.#leave(ws, msg.room);
      default:
        return undefined;
    }
  }

  #rateOk(ws) {
    const now = Date.now();
    if (!ws.chatRate || now - ws.chatRate.start > RATE_WINDOW_MS) ws.chatRate = { start: now, count: 0 };
    ws.chatRate.count++;
    return ws.chatRate.count <= RATE_MAX;
  }

  #join(ws, { room: id, member }) {
    if (!ROOM_ID.test(id || '') || !MEMBER_ID.test(member || '')) {
      return send(ws, { t: 'chat-error', room: id, code: 'bad_request' });
    }
    ws.chatRooms ??= new Map(); // room id -> member id
    if (ws.chatRooms.has(id)) return undefined;
    if (ws.chatRooms.size >= MAX_ROOMS_PER_SOCKET) return send(ws, { t: 'chat-error', room: id, code: 'too_many_rooms' });

    // Rooms derived from a transfer key are created on first join; their id is
    // unguessable because it is derived from that secret key.
    let room = this.rooms.get(id);
    if (!room) {
      if (!this.newRooms.take(ws.ip || 'unknown')) return send(ws, { t: 'chat-error', room: id, code: 'rate_limited' });
      try {
        room = this.#newRoom(id);
      } catch {
        return send(ws, { t: 'chat-error', room: id, code: 'chat_full' });
      }
    }
    if (room.members.size >= this.maxMembers && !room.members.has(member)) {
      return send(ws, { t: 'chat-error', room: id, code: 'room_full' });
    }
    const previous = room.members.get(member);
    if (previous && previous !== ws) previous.chatRooms?.delete(id);
    room.members.set(member, ws);
    room.emptySince = null;
    if (room.members.size > 1) room.used = true;
    ws.chatRooms.set(id, member);
    send(ws, {
      t: 'chat-joined',
      room: id,
      you: member,
      members: [...room.members.keys()],
      history: room.history,
    });
    this.#broadcast(room, { t: 'chat-presence', room: id, member, event: 'join', count: room.members.size }, ws);
    return undefined;
  }

  #memberOf(ws, id) {
    const member = ws.chatRooms?.get(id);
    const room = member && this.rooms.get(id);
    return room && room.members.get(member) === ws ? { room, member } : null;
  }

  #send(ws, { room: id, id: messageId, data }) {
    const joined = this.#memberOf(ws, id);
    if (!joined) return send(ws, { t: 'chat-error', room: id, code: 'not_joined' });
    if (!MESSAGE_ID.test(messageId || '') || typeof data !== 'string' || !B64URL.test(data)) {
      return send(ws, { t: 'chat-error', room: id, code: 'bad_request' });
    }
    if (data.length > MAX_MESSAGE_CHARS) return send(ws, { t: 'chat-error', room: id, code: 'too_large' });
    const { room, member } = joined;
    room.used = true;
    const entry = { id: messageId, from: member, data, ts: Date.now() };
    room.history.push(entry);
    room.historyChars += data.length;
    while (room.history.length > HISTORY_MESSAGES || room.historyChars > HISTORY_CHARS) {
      room.historyChars -= room.history.shift().data.length;
    }
    this.#broadcast(room, { t: 'chat-msg', room: id, ...entry });
    return undefined;
  }

  // Ephemeral encrypted events (names, typing). Not kept in history.
  #signal(ws, { room: id, data }) {
    const joined = this.#memberOf(ws, id);
    if (!joined || typeof data !== 'string' || data.length > MAX_SIGNAL_CHARS || !B64URL.test(data)) return;
    this.#broadcast(joined.room, { t: 'chat-signal', room: id, from: joined.member, data }, ws);
  }

  #leave(ws, id) {
    const joined = this.#memberOf(ws, id);
    ws.chatRooms?.delete(id);
    if (!joined) return;
    const { room, member } = joined;
    room.members.delete(member);
    if (room.members.size === 0) room.emptySince = Date.now();
    this.#broadcast(room, { t: 'chat-presence', room: id, member, event: 'leave', count: room.members.size });
  }

  onClose(ws) {
    for (const id of [...(ws.chatRooms?.keys() || [])]) this.#leave(ws, id);
  }

  #broadcast(room, message, except = null) {
    const payload = JSON.stringify(message);
    for (const ws of room.members.values()) {
      if (ws !== except && ws.readyState === OPEN) ws.send(payload);
    }
  }

  sweep() {
    const now = Date.now();
    this.newRooms.sweep();
    const emptyTtl = this.config.chat.emptyRoomMinutes * 60_000;
    for (const [id, room] of this.rooms) {
      if (room.code && room.code.expiresAt <= now) {
        this.codes.delete(room.code.lookup);
        room.code = null;
      }
      // Rooms with an invite code stay for the code's lifetime even if unused.
      const ttl = room.used || room.code ? emptyTtl : UNUSED_ROOM_MS;
      if (room.members.size === 0 && room.emptySince && now - room.emptySince > ttl) {
        if (room.code) this.codes.delete(room.code.lookup);
        this.rooms.delete(id);
      }
    }
  }
}
