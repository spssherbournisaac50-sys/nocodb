import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';
import { DIRECT_CHUNK_SIZE } from '../public/js/shared/chunks.js';
import { codeLookup, generateCode, openKeyWithCode, sealKeyWithCode } from '../public/js/shared/code.js';
import { decryptChunk, decryptJson, encryptChunk, generateFileKey, importFileKey } from '../public/js/shared/crypto.js';
import { client, createTransfer, randomData, startServer, uploadAll } from './helpers.js';

let srv;
let api;

before(async () => {
  srv = await startServer({
    limits: { anonymous: { maxBytes: 8 * 1024 * 1024, maxHours: 24, maxDownloads: 10 } },
    rateLimits: { codeFailuresPer10Min: 5 },
  });
  api = client(srv.base);
});

after(() => srv.stop());

// Chunk files are deleted in the background once a transfer ends.
async function assertGone(dir) {
  for (let i = 0; i < 50; i++) {
    try {
      await fs.access(dir);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`${dir} still exists`);
}

// Simulates the receiver's browser: code -> key -> manifest -> decrypted files.
async function receiveWithCode(code, ip = '10.0.0.1') {
  const claim = await api('POST', '/api/claim', {
    body: { lookup: await codeLookup(code) },
    headers: { 'X-Forwarded-For': ip },
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const rawKey = await openKeyWithCode(code, claim.body);
  return download(claim.body.id, rawKey);
}

async function download(id, rawKey) {
  const key = await importFileKey(rawKey);
  const info = await api('GET', `/api/transfers/${id}`);
  assert.equal(info.status, 200);
  const manifest = await decryptJson(key, info.body.manifest);
  const begin = await api('POST', `/api/transfers/${id}/downloads`);
  assert.equal(begin.status, 201, JSON.stringify(begin.body));
  const token = begin.body.token;
  const files = [];
  for (const entry of manifest.files) {
    const parts = [];
    for (let i = 0; i < entry.chunkCount; i++) {
      const res = await api('GET', `/api/transfers/${id}/chunks/${entry.firstChunk + i}`, {
        headers: { 'X-Download-Token': token },
        raw: true,
      });
      assert.equal(res.status, 200);
      const sealed = new Uint8Array(await res.arrayBuffer());
      parts.push(await decryptChunk(key, entry.firstChunk + i, sealed));
    }
    files.push({ name: entry.name, data: Buffer.concat(parts) });
  }
  const done = await api('POST', `/api/transfers/${id}/downloads/done`, { headers: { 'X-Download-Token': token } });
  assert.equal(done.status, 200);
  return { manifest, files, token };
}

describe('upload transfers', () => {
  test('send and receive files with a six-digit code (one-time)', async () => {
    const files = [
      { name: 'video.mp4', data: randomData(2.5 * 1024 * 1024) },
      { name: 'note.txt', data: new TextEncoder().encode('hello world') },
    ];
    const transfer = await createTransfer(api, { files, text: 'Here you go' });
    assert.equal(transfer.res.status, 201, JSON.stringify(transfer.res.body));
    assert.match(transfer.code, /^\d{6}$/);
    await uploadAll(api, transfer, files);

    const { manifest, files: received } = await receiveWithCode(transfer.code);
    assert.equal(manifest.text, 'Here you go');
    assert.equal(received.length, 2);
    assert.equal(received[0].name, 'video.mp4');
    assert.ok(Buffer.from(files[0].data).equals(received[0].data));
    assert.equal(received[1].data.toString(), 'hello world');

    const id = transfer.res.body.id;
    // One-time: no second download, chunks deleted, transfer reported as completed.
    const again = await api('POST', `/api/transfers/${id}/downloads`);
    assert.equal(again.status, 410);
    const info = await api('GET', `/api/transfers/${id}`);
    assert.equal(info.status, 410);
    assert.equal(info.body.status, 'completed');
    await assertGone(path.join(srv.dataDir, 'chunks', id));

    const status = await api('GET', `/api/transfers/${id}/status`, {
      headers: { Authorization: `Bearer ${transfer.res.body.manageToken}` },
    });
    assert.equal(status.body.status, 'completed');
    assert.equal(status.body.downloads, 1);
  });

  test('the server never sees file names or contents', async () => {
    const secretName = 'tax-return-2026.pdf';
    const files = [{ name: secretName, data: new TextEncoder().encode('very secret contents') }];
    const transfer = await createTransfer(api, { files });
    await uploadAll(api, transfer, files);
    const id = transfer.res.body.id;
    const db = await fs.readFile(path.join(srv.dataDir, 'quickdrop.db'));
    const wal = await fs.readFile(path.join(srv.dataDir, 'quickdrop.db-wal')).catch(() => Buffer.alloc(0));
    const chunk = await fs.readFile(path.join(srv.dataDir, 'chunks', id, '0'));
    for (const blob of [db, wal, chunk]) {
      assert.equal(blob.includes(secretName), false);
      assert.equal(blob.includes('very secret contents'), false);
      assert.equal(blob.includes(transfer.code), false);
    }
  });

  test('receiver can stream chunks while the sender is still uploading', async () => {
    const files = [{ name: 'live.bin', data: randomData(1.5 * 1024 * 1024) }];
    const transfer = await createTransfer(api, { files });
    const { id, manageToken } = transfer.res.body;
    const begin = await api('POST', `/api/transfers/${id}/downloads`);
    const pending = api('GET', `/api/transfers/${id}/chunks/0`, {
      headers: { 'X-Download-Token': begin.body.token },
      raw: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    const sealed = await encryptChunk(transfer.key, 0, files[0].data.subarray(0, transfer.plan.chunkSize));
    const put = await api('PUT', `/api/transfers/${id}/chunks/0`, {
      body: sealed,
      headers: { Authorization: `Bearer ${manageToken}` },
    });
    assert.equal(put.status, 200);
    const res = await pending;
    assert.equal(res.status, 200);
    const plain = await decryptChunk(transfer.key, 0, new Uint8Array(await res.arrayBuffer()));
    assert.ok(Buffer.from(plain).equals(Buffer.from(files[0].data.subarray(0, transfer.plan.chunkSize))));
  });

  test('link (QR) access works without the code and allows several downloads', async () => {
    const files = [{ name: 'a.txt', data: new TextEncoder().encode('abc') }];
    const transfer = await createTransfer(api, { files, maxDownloads: 2 });
    await uploadAll(api, transfer, files);
    const id = transfer.res.body.id;
    const first = await download(id, transfer.rawKey);
    assert.equal(first.files[0].data.toString(), 'abc');
    const info = await api('GET', `/api/transfers/${id}`);
    assert.equal(info.body.downloadsLeft, 1);
    const second = await download(id, transfer.rawKey);
    assert.equal(second.files[0].data.toString(), 'abc');
    assert.equal((await api('GET', `/api/transfers/${id}`)).status, 410);
  });

  test('text-only transfers work', async () => {
    const transfer = await createTransfer(api, { files: [], text: 'https://example.com/meeting' });
    assert.equal(transfer.res.status, 201);
    const { manifest, files } = await receiveWithCode(transfer.code, '10.0.0.9');
    assert.equal(manifest.text, 'https://example.com/meeting');
    assert.equal(files.length, 0);
  });

  test('rejects uploads over the size limit', async () => {
    const res = await api('POST', '/api/transfers', {
      body: { mode: 'upload', manifest: 'AAAA', chunkSize: 1048576, chunkCount: 9, totalSize: 9 * 1048576 },
    });
    assert.equal(res.status, 413);
    assert.equal(res.body.error, 'too_large');
  });

  test('rejects tampered or oversized chunks', async () => {
    const files = [{ name: 'x', data: randomData(100) }];
    const transfer = await createTransfer(api, { files });
    const { id, manageToken } = transfer.res.body;
    const tooBig = await api('PUT', `/api/transfers/${id}/chunks/0`, {
      body: randomData(1048576 + 17),
      headers: { Authorization: `Bearer ${manageToken}` },
    });
    assert.equal(tooBig.status, 400);
    const wrongToken = await api('PUT', `/api/transfers/${id}/chunks/0`, {
      body: randomData(116),
      headers: { Authorization: 'Bearer nope' },
    });
    assert.equal(wrongToken.status, 403);
  });

  test('state-changing requests need the CSRF header', async () => {
    const res = await fetch(`${srv.base}/api/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
  });

  test('the sender can revoke a transfer', async () => {
    const files = [{ name: 'x', data: randomData(10) }];
    const transfer = await createTransfer(api, { files });
    await uploadAll(api, transfer, files);
    const { id, manageToken } = transfer.res.body;
    const del = await api('DELETE', `/api/transfers/${id}`, { headers: { Authorization: `Bearer ${manageToken}` } });
    assert.equal(del.status, 200);
    const info = await api('GET', `/api/transfers/${id}`);
    assert.equal(info.status, 410);
    assert.equal(info.body.status, 'revoked');
    const claim = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(transfer.code) },
      headers: { 'X-Forwarded-For': '10.0.0.2' },
    });
    assert.equal(claim.status, 404);
  });

  test('expired transfers are swept and their chunks deleted', async () => {
    const files = [{ name: 'x', data: randomData(10) }];
    const transfer = await createTransfer(api, { files, ttlHours: 1 });
    await uploadAll(api, transfer, files);
    const { id } = transfer.res.body;
    srv.app.db.prepare('UPDATE transfers SET expires_at = ?, code_expires_at = ? WHERE id = ?').run(1, 1, id);
    srv.app.service.sweep();
    const info = await api('GET', `/api/transfers/${id}`);
    assert.equal(info.body.status, 'expired');
    await assertGone(path.join(srv.dataDir, 'chunks', id));
  });
});

describe('six-digit codes', () => {
  test('codes are single-use for one-time transfers', async () => {
    const transfer = await createTransfer(api, { files: [{ name: 'x', data: randomData(10) }] });
    const lookup = await codeLookup(transfer.code);
    const first = await api('POST', '/api/claim', { body: { lookup }, headers: { 'X-Forwarded-For': '10.0.1.1' } });
    assert.equal(first.status, 200);
    const second = await api('POST', '/api/claim', { body: { lookup }, headers: { 'X-Forwarded-For': '10.0.1.1' } });
    assert.equal(second.status, 404);
  });

  test('guessing is rate limited per IP', async () => {
    const transfer = await createTransfer(api, { files: [{ name: 'x', data: randomData(10) }] });
    const attacker = { 'X-Forwarded-For': '10.6.6.6' };
    let wrong = 0;
    for (let n = 0; wrong < 5; n++) {
      const guess = String(n).padStart(6, '0');
      if (guess === transfer.code) continue;
      const res = await api('POST', '/api/claim', { body: { lookup: await codeLookup(guess) }, headers: attacker });
      if (res.status === 404) wrong++;
    }
    const blocked = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(transfer.code) },
      headers: attacker,
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    // Other people are unaffected.
    const legit = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(transfer.code) },
      headers: { 'X-Forwarded-For': '10.0.2.2' },
    });
    assert.equal(legit.status, 200);
  });

  test('the sender can issue a new code, which replaces the old one', async () => {
    const transfer = await createTransfer(api, { files: [{ name: 'x', data: randomData(10) }] });
    const { id, manageToken } = transfer.res.body;
    let newCode;
    do newCode = generateCode();
    while (newCode === transfer.code);
    const sealed = await sealKeyWithCode(newCode, transfer.rawKey, 10_000);
    const res = await api('POST', `/api/transfers/${id}/code`, {
      body: { code: sealed },
      headers: { Authorization: `Bearer ${manageToken}` },
    });
    assert.equal(res.status, 200);
    const old = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(transfer.code) },
      headers: { 'X-Forwarded-For': '10.0.3.3' },
    });
    assert.equal(old.status, 404);
    const fresh = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(newCode) },
      headers: { 'X-Forwarded-For': '10.0.3.3' },
    });
    assert.equal(fresh.status, 200);
    assert.deepEqual(await openKeyWithCode(newCode, fresh.body), transfer.rawKey);
  });

  test('two active transfers cannot share a code', async () => {
    const transfer = await createTransfer(api, { files: [{ name: 'x', data: randomData(10) }] });
    const clash = await api('POST', '/api/transfers', {
      body: {
        mode: 'upload',
        manifest: 'AAAA',
        chunkSize: 1048576,
        chunkCount: 0,
        totalSize: 0,
        code: await sealKeyWithCode(transfer.code, transfer.rawKey, 10_000),
      },
    });
    assert.equal(clash.status, 409);
    assert.equal(clash.body.error, 'code_taken');
  });
});

describe('accounts (optional)', () => {
  test('sign up, see your transfers, revoke, sign out', async () => {
    const signup = await api('POST', '/api/auth/signup', {
      body: { email: 'Someone@Example.com', password: 'correct horse battery' },
    });
    assert.equal(signup.status, 201);
    const cookie = signup.headers.get('set-cookie').split(';')[0];
    assert.match(cookie, /^qd_session=/);
    const authed = client(srv.base, { Cookie: cookie });

    const me = await authed('GET', '/api/auth/me');
    assert.equal(me.body.user.email, 'someone@example.com');

    const config = await authed('GET', '/api/config');
    assert.equal(config.body.limits.maxHours, 168);

    const transfer = await createTransfer(authed, { files: [{ name: 'x', data: randomData(10) }], ttlHours: 100 });
    assert.equal(transfer.res.status, 201);
    assert.ok(transfer.res.body.expiresAt - Date.now() > 99 * 3600_000);

    const list = await authed('GET', '/api/me/transfers');
    assert.equal(list.body.transfers.length, 1);
    assert.equal(list.body.transfers[0].id, transfer.res.body.id);

    // Owners can revoke with just their session.
    const del = await authed('DELETE', `/api/transfers/${transfer.res.body.id}`);
    assert.equal(del.status, 200);

    const dup = await api('POST', '/api/auth/signup', { body: { email: 'someone@example.com', password: 'whatever123' } });
    assert.equal(dup.status, 409);

    const badLogin = await api('POST', '/api/auth/login', { body: { email: 'someone@example.com', password: 'nope-nope' } });
    assert.equal(badLogin.status, 401);
    const login = await api('POST', '/api/auth/login', {
      body: { email: 'someone@example.com', password: 'correct horse battery' },
    });
    assert.equal(login.status, 200);

    await authed('POST', '/api/auth/logout');
    const after = await authed('GET', '/api/auth/me');
    assert.equal(after.body.user, null);
  });

  test('anonymous users get anonymous limits', async () => {
    const res = await api('GET', '/api/config');
    assert.equal(res.body.user, null);
    assert.equal(res.body.limits.maxHours, 24);
    const transfer = await createTransfer(api, { files: [{ name: 'x', data: randomData(10) }], ttlHours: 100 });
    assert.ok(transfer.res.body.expiresAt - Date.now() <= 24 * 3600_000 + 1000);
  });
});

describe('live transfers', () => {
  function socket() {
    const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws`);
    const queue = [];
    const waiters = [];
    ws.on('message', (data, isBinary) => {
      const msg = isBinary ? { binary: Buffer.from(data) } : JSON.parse(data.toString());
      const idx = waiters.findIndex((w) => w.match(msg));
      if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    ws.next = (match) => {
      const idx = queue.findIndex(match);
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    };
    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));
    return new Promise((resolve) => ws.on('open', () => resolve(ws)));
  }

  test('pairs sender and receiver, forwards signals and relays encrypted frames', async () => {
    const files = [{ name: 'clip.mov', data: randomData(DIRECT_CHUNK_SIZE + 10) }];
    const transfer = await createTransfer(api, { files, mode: 'direct' });
    const { id, manageToken } = transfer.res.body;

    const host = await socket();
    host.sendJson({ t: 'host', id, token: manageToken });
    assert.equal((await host.next((m) => m.t === 'hosted')).mode, 'direct');
    assert.equal((await api('GET', `/api/transfers/${id}`)).body.hostOnline, true);

    const peer = await socket();
    peer.sendJson({ t: 'join', id });
    const joined = await peer.next((m) => m.t === 'joined');
    assert.ok(Array.isArray(joined.iceServers));
    await host.next((m) => m.t === 'peer-joined');

    // A second receiver is turned away while the first is connected.
    const intruder = await socket();
    intruder.sendJson({ t: 'join', id });
    assert.equal((await intruder.next((m) => m.t === 'error')).code, 'busy');
    intruder.close();

    host.sendJson({ t: 'signal', data: { sdp: { type: 'offer', sdp: 'x' } } });
    assert.equal((await peer.next((m) => m.t === 'signal')).data.sdp.type, 'offer');

    peer.sendJson({ t: 'relay', data: '{"t":"start","from":0}' });
    assert.equal((await host.next((m) => m.t === 'relay')).data, '{"t":"start","from":0}');

    const frame = await encryptChunk(transfer.key, 0, files[0].data.subarray(0, DIRECT_CHUNK_SIZE));
    host.send(frame);
    const relayed = await peer.next((m) => m.binary);
    const plain = await decryptChunk(transfer.key, 0, new Uint8Array(relayed.binary));
    assert.equal(plain.length, DIRECT_CHUNK_SIZE);

    peer.sendJson({ t: 'complete' });
    const done = await host.next((m) => m.t === 'peer-complete');
    assert.equal(done.downloads, 1);
    const ended = await host.next((m) => m.t === 'event' && m.kind === 'ended');
    assert.equal(ended.status, 'completed');
    host.close();
    peer.close();
  });

  test('receivers are told when the sender is offline', async () => {
    const transfer = await createTransfer(api, { files: [{ name: 'x', data: randomData(10) }], mode: 'direct' });
    const peer = await socket();
    peer.sendJson({ t: 'join', id: transfer.res.body.id });
    assert.equal((await peer.next((m) => m.t === 'error')).code, 'host_offline');
    peer.close();
  });

  test('upload senders get live events', async () => {
    const files = [{ name: 'x', data: randomData(10) }];
    const transfer = await createTransfer(api, { files });
    const { id, manageToken } = transfer.res.body;
    const watcher = await socket();
    watcher.sendJson({ t: 'host', id, token: manageToken });
    await watcher.next((m) => m.t === 'hosted');
    await uploadAll(api, transfer, files);
    await watcher.next((m) => m.kind === 'upload-complete');
    await receiveWithCode(transfer.code, '10.0.4.4');
    const used = await watcher.next((m) => m.kind === 'code-used');
    assert.equal(used.device, 'Unknown device');
    await watcher.next((m) => m.kind === 'download-started');
    await watcher.next((m) => m.kind === 'download-complete');
    assert.equal((await watcher.next((m) => m.kind === 'ended')).status, 'completed');
    watcher.close();
  });
});

describe('web app', () => {
  test('serves the app shell with strict security headers', async () => {
    const res = await fetch(`${srv.base}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Switch Text/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    for (const route of ['/receive', '/account', '/r/AAAAAAAAAAAAAAAAAAAAAA']) {
      assert.equal((await fetch(srv.base + route)).status, 200, route);
    }
  });

  test('serves vendor libraries and blocks path traversal', async () => {
    assert.equal((await fetch(`${srv.base}/vendor/qrcode.mjs`)).status, 200);
    assert.equal((await fetch(`${srv.base}/vendor/jsQR.js`)).status, 200);
    assert.equal((await fetch(`${srv.base}/js/shared/crypto.js`)).status, 200);
    assert.equal((await fetch(`${srv.base}/..%2fserver%2fapp.js`)).status, 404);
    assert.equal((await fetch(`${srv.base}/%2e%2e/package.json`)).status, 404);
  });
});

describe('free-hosting profile (no stored uploads, no accounts)', () => {
  let free;
  let freeApi;

  before(async () => {
    free = await startServer({
      accountsEnabled: false,
      limits: {
        anonymous: { maxBytes: 0, maxHours: 24, maxDownloads: 10 },
        account: { maxBytes: 0, maxHours: 24, maxDownloads: 10 },
      },
    });
    freeApi = client(free.base);
  });

  after(() => free.stop());

  test('advertises what the server offers', async () => {
    const res = await freeApi('GET', '/api/config');
    assert.equal(res.body.accountsEnabled, false);
    assert.equal(res.body.signupEnabled, false);
    assert.equal(res.body.limits.maxBytes, 0);
  });

  test('accounts are unavailable', async () => {
    const signup = await freeApi('POST', '/api/auth/signup', { body: { email: 'a@b.co', password: 'password123' } });
    assert.equal(signup.status, 404);
    const login = await freeApi('POST', '/api/auth/login', { body: { email: 'a@b.co', password: 'password123' } });
    assert.equal(login.status, 404);
  });

  test('files must go Live, text messages still work', async () => {
    const files = [{ name: 'x', data: randomData(10) }];
    const upload = await createTransfer(freeApi, { files });
    assert.equal(upload.res.status, 413);
    const live = await createTransfer(freeApi, { files, mode: 'direct' });
    assert.equal(live.res.status, 201);
    const text = await createTransfer(freeApi, { files: [], text: 'hello' });
    assert.equal(text.res.status, 201);
  });
});

describe('sender reconnects', () => {
  test('a sender whose transfer no longer exists is told so', async () => {
    const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws`);
    await new Promise((resolve) => ws.on('open', resolve));
    const reply = new Promise((resolve) => ws.once('message', (data) => resolve(JSON.parse(data.toString()))));
    ws.send(JSON.stringify({ t: 'host', id: 'AAAAAAAAAAAAAAAAAAAAAA', token: 'whatever' }));
    assert.deepEqual(await reply, { t: 'error', code: 'forbidden' });
    ws.close();
  });
});

describe('anonymous chat', () => {
  const memberId = () => randomData(16).reduce((s, b) => s + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b & 63], '').slice(0, 16);

  async function chatSocket() {
    const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws`);
    const queue = [];
    const waiters = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      const idx = waiters.findIndex((w) => w.match(msg));
      if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    ws.next = (match) => {
      const idx = queue.findIndex(match);
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    };
    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));
    await new Promise((resolve) => ws.on('open', resolve));
    return ws;
  }

  async function createChat(ip = '10.9.0.1') {
    const rawKey = generateFileKey();
    const code = generateCode();
    const res = await api('POST', '/api/chats', {
      body: { code: await sealKeyWithCode(code, rawKey, 10_000) },
      headers: { 'X-Forwarded-For': ip },
    });
    return { res, code, rawKey, key: await importFileKey(rawKey) };
  }

  test('a chat code opens the chat, with the key only the browser can unwrap', async () => {
    const chat = await createChat();
    assert.equal(chat.res.status, 201);
    const claim = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(chat.code) },
      headers: { 'X-Forwarded-For': '10.9.0.2' },
    });
    assert.equal(claim.status, 200);
    assert.equal(claim.body.kind, 'chat');
    assert.equal(claim.body.id, chat.res.body.id);
    assert.deepEqual(await openKeyWithCode(chat.code, claim.body), chat.rawKey);
    // Group invite: the code keeps working for more people.
    const again = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(chat.code) },
      headers: { 'X-Forwarded-For': '10.9.0.3' },
    });
    assert.equal(again.status, 200);
  });

  test('chats and transfers never share a code', async () => {
    const chat = await createChat();
    const clash = await api('POST', '/api/transfers', {
      body: {
        mode: 'upload',
        manifest: 'AAAA',
        chunkSize: 1048576,
        chunkCount: 0,
        totalSize: 0,
        code: await sealKeyWithCode(chat.code, generateFileKey(), 10_000),
      },
    });
    assert.equal(clash.status, 409);
    const transfer = await createTransfer(api, { files: [{ name: 'x', data: randomData(10) }] });
    const chatClash = await api('POST', '/api/chats', {
      body: { code: await sealKeyWithCode(transfer.code, generateFileKey(), 10_000) },
    });
    assert.equal(chatClash.status, 409);
  });

  test('only the creator can issue a new code', async () => {
    const chat = await createChat();
    const id = chat.res.body.id;
    const sealed = await sealKeyWithCode(generateCode(), chat.rawKey, 10_000);
    const denied = await api('POST', `/api/chats/${id}/code`, { body: { code: sealed }, headers: { Authorization: 'Bearer nope' } });
    assert.equal(denied.status, 403);
    const ok = await api('POST', `/api/chats/${id}/code`, {
      body: { code: sealed },
      headers: { Authorization: `Bearer ${chat.res.body.ownerToken}` },
    });
    assert.equal(ok.status, 200);
  });

  test('relays encrypted messages, presence and history; the server only sees ciphertext', async () => {
    const { encryptMessage, decryptMessage } = await import('../public/js/shared/crypto.js');
    const chat = await createChat();
    const room = chat.res.body.id;
    const alice = await chatSocket();
    const aliceId = memberId();
    alice.sendJson({ t: 'chat-join', room, member: aliceId });
    const joined = await alice.next((m) => m.t === 'chat-joined');
    assert.deepEqual(joined.members, [aliceId]);

    const secret = 'meet at the blue door';
    const data = await encryptMessage(chat.key, { type: 'text', name: 'Alice', text: secret });
    assert.equal(data.includes(secret), false);
    alice.sendJson({ t: 'chat-send', room, id: 'AAAAAAAAAAAAAAAA', data });
    const echo = await alice.next((m) => m.t === 'chat-msg');
    assert.equal(echo.from, aliceId);
    assert.ok(echo.ts > 0);

    // A later joiner gets the encrypted history and can decrypt it with the key.
    const bob = await chatSocket();
    const bobId = memberId();
    bob.sendJson({ t: 'chat-join', room, member: bobId });
    const bobJoined = await bob.next((m) => m.t === 'chat-joined');
    assert.equal(bobJoined.history.length, 1);
    assert.equal((await decryptMessage(chat.key, bobJoined.history[0].data)).text, secret);
    const presence = await alice.next((m) => m.t === 'chat-presence');
    assert.deepEqual([presence.member, presence.event, presence.count], [bobId, 'join', 2]);

    bob.sendJson({ t: 'chat-signal', room, data: await encryptMessage(chat.key, { type: 'typing' }) });
    assert.equal((await alice.next((m) => m.t === 'chat-signal')).from, bobId);

    // Members can't post into rooms they haven't joined, or pretend to be someone else.
    const eve = await chatSocket();
    eve.sendJson({ t: 'chat-send', room, id: 'BBBBBBBBBBBBBBBB', data });
    assert.equal((await eve.next((m) => m.t === 'chat-error')).code, 'not_joined');

    bob.close();
    assert.equal((await alice.next((m) => m.t === 'chat-presence')).event, 'leave');
    alice.close();
    eve.close();
  });

  test('rejects oversized messages and floods', async () => {
    const chat = await createChat();
    const room = chat.res.body.id;
    const ws = await chatSocket();
    ws.sendJson({ t: 'chat-join', room, member: memberId() });
    await ws.next((m) => m.t === 'chat-joined');
    ws.sendJson({ t: 'chat-send', room, id: 'CCCCCCCCCCCCCCCC', data: 'A'.repeat(17 * 1024) });
    assert.equal((await ws.next((m) => m.t === 'chat-error')).code, 'too_large');
    for (let i = 0; i < 45; i++) ws.sendJson({ t: 'chat-send', room, id: `D${String(i).padStart(15, '0')}`, data: 'AAAA' });
    assert.equal((await ws.next((m) => m.t === 'chat-error' && m.code === 'rate_limited')).code, 'rate_limited');
    ws.close();
  });

  test('empty rooms and their codes are forgotten', async () => {
    const chat = await createChat();
    const room = chat.res.body.id;
    const ws = await chatSocket();
    ws.sendJson({ t: 'chat-join', room, member: memberId() });
    await ws.next((m) => m.t === 'chat-joined');
    ws.close();
    await new Promise((r) => setTimeout(r, 100));
    srv.app.chat.rooms.get(room).emptySince = 1;
    srv.app.chat.sweep();
    assert.equal(srv.app.chat.rooms.has(room), false);
    const claim = await api('POST', '/api/claim', {
      body: { lookup: await codeLookup(chat.code) },
      headers: { 'X-Forwarded-For': '10.9.0.9' },
    });
    assert.equal(claim.status, 404);
  });
});

describe('ads', () => {
  test('are off unless the owner configures an ad network', async () => {
    const config = await api('GET', '/api/config');
    assert.equal(config.body.ads, null);
    assert.equal((await fetch(`${srv.base}/ads/frame`)).status, 404);
    assert.equal((await fetch(`${srv.base}/ads.txt`)).status, 404);
  });

  test('run isolated in their own frame, only in approved places', async () => {
    const adSrv = await startServer({
      ads: {
        enabled: true,
        html: '<div id="ad">Sponsored</div><script>window.x = 1</script>',
        placements: ['home', 'received'],
        height: 250,
        label: 'Advertisement',
        adsTxt: 'example.com, pub-123, DIRECT',
      },
    });
    try {
      const adApi = client(adSrv.base);
      const config = await adApi('GET', '/api/config');
      assert.deepEqual(config.body.ads, { placements: ['home', 'received'], height: 250, label: 'Advertisement' });

      const frame = await fetch(`${adSrv.base}/ads/frame?slot=home`);
      assert.equal(frame.status, 200);
      assert.match(await frame.text(), /<div id="ad">Sponsored<\/div>/);
      assert.match(frame.headers.get('content-security-policy'), /frame-ancestors 'self'/);
      assert.equal(frame.headers.get('x-frame-options'), 'SAMEORIGIN');

      // The app pages themselves keep the strict policy: no third-party scripts.
      const page = await fetch(`${adSrv.base}/`);
      assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
      assert.equal(page.headers.get('x-frame-options'), 'DENY');

      assert.equal(await (await fetch(`${adSrv.base}/ads.txt`)).text(), 'example.com, pub-123, DIRECT\n');
    } finally {
      await adSrv.stop();
    }
  });

  test('placements are limited to the safe list', async () => {
    const { loadConfig } = await import('../server/config.js');
    const config = loadConfig({}, { ADS_HTML: '<b>ad</b>', ADS_PLACEMENTS: 'home,chat-room,during-transfer,received' });
    assert.deepEqual(config.ads.placements, ['home', 'received']);
    assert.equal(loadConfig({}, { ADS_HTML: '<b>ad</b>', ADS_DISABLED: 'true' }).ads.enabled, false);
  });
});

describe('launch: link previews and search engines', () => {
  test('pages carry full link-preview tags', async () => {
    const html = await (await fetch(`${srv.base}/`)).text();
    assert.match(html, new RegExp(`<meta property="og:image" content="${srv.base}/og-image.png">`));
    assert.match(html, new RegExp(`<link rel="canonical" href="${srv.base}/">`));
    assert.match(html, /twitter:card" content="summary_large_image"/);
    const image = await fetch(`${srv.base}/og-image.png`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
  });

  test('private transfer and chat links are kept out of search engines', async () => {
    const privateLink = await fetch(`${srv.base}/r/AAAAAAAAAAAAAAAAAAAAAA`);
    assert.equal(privateLink.headers.get('x-robots-tag'), 'noindex, nofollow');
    const chatLink = await fetch(`${srv.base}/c/AAAAAAAAAAAAAAAAAAAAAA`);
    assert.equal(chatLink.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal((await fetch(`${srv.base}/`)).headers.get('x-robots-tag'), null);

    const robots = await (await fetch(`${srv.base}/robots.txt`)).text();
    assert.match(robots, /Disallow: \/r\//);
    assert.match(robots, /Disallow: \/c\//);
    assert.match(robots, new RegExp(`Sitemap: ${srv.base}/sitemap.xml`));

    const sitemap = await (await fetch(`${srv.base}/sitemap.xml`)).text();
    for (const page of ['/', '/receive', '/chat', '/privacy', '/terms']) {
      assert.match(sitemap, new RegExp(`<loc>${srv.base}${page}</loc>`));
    }
    assert.doesNotMatch(sitemap, /\/r\/|\/c\//);
  });

  test('a configured public address wins over the request host', async () => {
    const { loadConfig } = await import('../server/config.js');
    assert.equal(loadConfig({}, { RENDER_EXTERNAL_URL: 'https://switch-text.onrender.com/' }).publicUrl, 'https://switch-text.onrender.com');
    assert.equal(
      loadConfig({}, { PUBLIC_URL: 'https://switchtext.in', RENDER_EXTERNAL_URL: 'https://x.onrender.com' }).publicUrl,
      'https://switchtext.in',
    );
  });

  test('the terms page is served', async () => {
    assert.equal((await fetch(`${srv.base}/terms`)).status, 200);
  });
});

describe('speed and robustness', () => {
  test('the page ships its settings inline, so the first screen needs no extra request', async () => {
    const html = await (await fetch(`${srv.base}/receive`)).text();
    const match = html.match(/<script type="application\/json" id="boot-config">([^<]*)<\/script>/);
    assert.ok(match, 'boot config script present');
    const boot = JSON.parse(match[1]);
    assert.equal(boot.appName, 'Switch Text');
    assert.equal(boot.user, null);
    assert.match(html, new RegExp(`<link rel="canonical" href="${srv.base}/receive">`));
    assert.match(html, /rel="modulepreload" href="\/js\/send.js"/);
  });

  test('private links never canonicalise to themselves', async () => {
    const html = await (await fetch(`${srv.base}/r/AAAAAAAAAAAAAAAAAAAAAA`)).text();
    assert.match(html, new RegExp(`<link rel="canonical" href="${srv.base}/">`));
  });

  test('text files are compressed and images cached', async () => {
    const zlib = await import('node:zlib');
    for (const [encoding, decode] of [['gzip', zlib.gunzipSync], ['br', zlib.brotliDecompressSync]]) {
      const res = await fetch(`${srv.base}/js/send.js`, { headers: { 'Accept-Encoding': encoding } });
      // fetch() transparently decodes; check the header and compare with an uncompressed copy.
      assert.equal(res.headers.get('content-encoding'), encoding);
      assert.equal(res.headers.get('vary'), 'Accept-Encoding');
      assert.ok((await res.text()).includes('export function renderSend'));
      assert.equal(typeof decode, 'function');
    }
    const plain = await fetch(`${srv.base}/js/send.js`, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(plain.headers.get('content-encoding'), null);
    const icon = await fetch(`${srv.base}/icons/icon-192.png`);
    assert.equal(icon.headers.get('cache-control'), 'public, max-age=86400');
    assert.equal((await fetch(`${srv.base}/js/main.js`)).headers.get('cache-control'), 'no-cache');
  });

  test('unknown pages get a friendly 404', async () => {
    const res = await fetch(`${srv.base}/no-such-page`, { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 404);
    assert.match(await res.text(), /Page not found/);
    assert.equal((await fetch(`${srv.base}/404.html`)).status, 404);
  });

  test('live senders get ten minutes to come back after switching apps', async () => {
    const { loadConfig } = await import('../server/config.js');
    assert.equal(loadConfig({}, {}).hostGraceSeconds, 600);
  });
});

describe('chat abuse limits', () => {
  test('one IP can only open so many new rooms, and unused empty rooms vanish fast', async () => {
    const small = await startServer({ chat: { roomsPerHourPerIp: 3 } });
    try {
      const ws = new WebSocket(`${small.base.replace('http', 'ws')}/ws`, { headers: { 'X-Forwarded-For': '10.7.7.7' } });
      await new Promise((r) => ws.on('open', r));
      const replies = [];
      ws.on('message', (d) => replies.push(JSON.parse(d.toString())));
      const ids = ['A', 'B', 'C', 'D'].map((c) => c.repeat(22));
      for (const [i, room] of ids.entries()) {
        ws.send(JSON.stringify({ t: 'chat-join', room, member: `member${i}aaaaaaaaaa`.slice(0, 16) }));
      }
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(replies.filter((m) => m.t === 'chat-joined').length, 3);
      assert.equal(replies.find((m) => m.t === 'chat-error')?.code, 'rate_limited');
      ws.close();
      await new Promise((r) => setTimeout(r, 150));
      for (const room of small.app.chat.rooms.values()) room.emptySince = Date.now() - 3 * 60_000;
      small.app.chat.sweep();
      assert.equal(small.app.chat.rooms.size, 0, 'unused rooms are removed after 2 minutes');
    } finally {
      await small.stop();
    }
  });
});

describe('TURN relay (Cloudflare)', () => {
  async function fakeCloudflare({ fail = false } = {}) {
    const calls = [];
    const server = (await import('node:http')).createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
        if (fail) {
          res.writeHead(500);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
            {
              urls: [
                'turn:turn.cloudflare.com:3478?transport=udp',
                'turn:turn.cloudflare.com:53?transport=udp',
                'turns:turn.cloudflare.com:443?transport=tcp',
              ],
              username: 'short-lived-user',
              credential: 'short-lived-pass',
            },
          ],
        }));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { calls, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
  }

  async function pair(base, transferApi) {
    const transfer = await createTransfer(transferApi, { files: [{ name: 'x', data: randomData(10) }], mode: 'direct' });
    const open = async () => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
      ws.msgs = [];
      ws.on('message', (d) => ws.msgs.push(JSON.parse(d.toString())));
      await new Promise((r) => ws.on('open', r));
      return ws;
    };
    const host = await open();
    host.send(JSON.stringify({ t: 'host', id: transfer.res.body.id, token: transfer.res.body.manageToken }));
    await new Promise((r) => setTimeout(r, 50));
    const peer = await open();
    peer.send(JSON.stringify({ t: 'join', id: transfer.res.body.id }));
    for (let i = 0; i < 50 && !(peer.msgs.some((m) => m.t === 'joined') && host.msgs.some((m) => m.t === 'peer-joined')); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const joined = peer.msgs.find((m) => m.t === 'joined');
    const peerJoined = host.msgs.find((m) => m.t === 'peer-joined');
    host.close();
    peer.close();
    return { joined, peerJoined };
  }

  test('both devices get short-lived TURN credentials; the API token stays on the server', async () => {
    const cf = await fakeCloudflare();
    const turnSrv = await startServer({
      iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
      turn: { cloudflareKeyId: 'key-123', cloudflareApiToken: 'secret-token', cloudflareApiBase: cf.base },
    });
    try {
      const turnApi = client(turnSrv.base);
      const { joined, peerJoined } = await pair(turnSrv.base, turnApi);
      const turnEntry = joined.iceServers.find((s) => s.username);
      assert.deepEqual(turnEntry, {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
        username: 'short-lived-user',
        credential: 'short-lived-pass',
      });
      assert.deepEqual(peerJoined.iceServers, joined.iceServers);
      assert.equal(cf.calls[0].url, '/v1/turn/keys/key-123/credentials/generate-ice-servers');
      assert.equal(cf.calls[0].auth, 'Bearer secret-token');
      assert.equal(cf.calls[0].body.ttl, 86400);

      // Cached: a second transfer doesn't ask Cloudflare again.
      await pair(turnSrv.base, turnApi);
      assert.equal(cf.calls.length, 1);

      // Never exposed to every visitor.
      const config = await turnApi('GET', '/api/config');
      assert.equal(JSON.stringify(config.body).includes('short-lived'), false);
      assert.equal(JSON.stringify(config.body).includes('secret-token'), false);
      const html = await (await fetch(`${turnSrv.base}/`)).text();
      assert.equal(html.includes('short-lived'), false);
    } finally {
      await turnSrv.stop();
      cf.close();
    }
  });

  test('if Cloudflare is down, transfers still work with STUN and the server relay', async () => {
    const cf = await fakeCloudflare({ fail: true });
    const turnSrv = await startServer({
      iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
      turn: { cloudflareKeyId: 'key-123', cloudflareApiToken: 'secret-token', cloudflareApiBase: cf.base },
    });
    try {
      const { joined } = await pair(turnSrv.base, client(turnSrv.base));
      assert.deepEqual(joined.iceServers, [{ urls: ['stun:stun.l.google.com:19302'] }]);
      assert.equal(joined.relayEnabled, true);
    } finally {
      await turnSrv.stop();
      cf.close();
    }
  });
});
