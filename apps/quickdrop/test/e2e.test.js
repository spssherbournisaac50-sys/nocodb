// Browser end-to-end tests: two independent browser contexts act as the sending
// and receiving devices. Requires Playwright with Chromium (npm run test:e2e).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import { startServer } from './helpers.js';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

let srv;
let browser;

before(async () => {
  srv = await startServer({ iceServers: [] });
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
});

after(async () => {
  await browser?.close();
  await srv?.stop();
});

async function device(options = {}) {
  const context = await browser.newContext({ acceptDownloads: true, ...options });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.errors = errors;
  return page;
}

function file(name, size, mimeType = 'application/octet-stream') {
  return { name, mimeType, buffer: crypto.randomBytes(size) };
}

async function compose(page, files, { text, mode } = {}) {
  await page.goto(`${srv.base}/`);
  await page.waitForSelector('.send-card');
  if (files.length) await page.setInputFiles('.send-card input[type=file]', files);
  if (text) await page.fill('.text-input', text);
  if (mode) await page.click(`.seg-btn[data-mode=${mode}]`);
  await page.click('.send-card .btn-primary');
  await page.waitForSelector('[data-testid=share-code]');
  const code = (await page.textContent('[data-testid=share-code]')).replace(/\D/g, '');
  const link = await page.inputValue('[data-testid=share-link]');
  return { code, link };
}

async function saved(download) {
  return fs.readFile(await download.path());
}

describe('Switch Text in the browser', () => {
  test('upload mode: send files + text, receive with the 6-digit code on a phone', async () => {
    const sender = await device({ viewport: { width: 1280, height: 900 } });
    const phone = await device({ ...devices['iPhone 13'] });
    const video = file('holiday.mp4', 3 * 1024 * 1024 + 123, 'video/mp4');
    const doc = file('report.pdf', 5000, 'application/pdf');
    const { code } = await compose(sender, [video, doc], { text: 'Photos from the trip 🎉', mode: 'upload' });
    assert.match(code, /^\d{6}$/);
    await sender.waitForSelector('text=Uploaded', { timeout: 20000 });

    await phone.goto(`${srv.base}/receive`);
    await phone.fill('[data-testid=code-input]', code);
    await phone.waitForSelector('[data-testid=accept]');
    assert.match(await phone.textContent('.offer-card'), /holiday\.mp4/);
    await phone.click('[data-testid=accept]');
    await phone.waitForSelector('[data-testid=done]', { timeout: 30000 });
    assert.equal(await phone.textContent('[data-testid=message]'), 'Photos from the trip 🎉');

    const buttons = phone.locator('.result .btn');
    const [first] = await Promise.all([phone.waitForEvent('download'), buttons.nth(0).click()]);
    assert.equal(first.suggestedFilename(), 'holiday.mp4');
    assert.ok((await saved(first)).equals(video.buffer));
    const [second] = await Promise.all([phone.waitForEvent('download'), buttons.nth(1).click()]);
    assert.ok((await saved(second)).equals(doc.buffer));

    const [zip] = await Promise.all([phone.waitForEvent('download'), phone.click('text=Save all (.zip)')]);
    const zipBytes = await saved(zip);
    assert.equal(zipBytes.readUInt32LE(0), 0x04034b50);

    // Sender sees live progress and delivery.
    await sender.waitForSelector('[data-testid=send-status]:has-text("Delivered")', { timeout: 10000 });
    assert.deepEqual(sender.errors, []);
    assert.deepEqual(phone.errors, []);
    await sender.context().close();
    await phone.context().close();
  });

  test('live mode: scanning the QR link streams directly over WebRTC', async () => {
    const sender = await device();
    const receiver = await device();
    const big = file('movie.mov', 2 * 1024 * 1024 + 777, 'video/quicktime');
    const { link } = await compose(sender, [big], { mode: 'direct' });
    assert.match(link, /\/r\/[\w-]{22}#[\w-]{43}$/);

    await receiver.goto(link);
    await receiver.waitForSelector('[data-testid=accept]');
    const [download] = await Promise.all([
      receiver.waitForEvent('download', { timeout: 40000 }),
      receiver.click('[data-testid=accept]'),
    ]);
    assert.ok((await saved(download)).equals(big.buffer));
    assert.match(await receiver.textContent('.done-card'), /Received/);
    await sender.waitForSelector('[data-testid=send-status]:has-text("Delivered")', { timeout: 10000 });
    assert.match(await sender.textContent('.timeline'), /Connected directly/);
    assert.deepEqual(sender.errors, []);
    assert.deepEqual(receiver.errors, []);
    await sender.context().close();
    await receiver.context().close();
  });

  test('live mode: falls back to the encrypted relay when a direct path is not possible', async () => {
    const sender = await device();
    const receiver = await device();
    const files = [file('a.bin', 700 * 1024), file('b.bin', 61440 * 3)];
    const { code, link } = await compose(sender, files, { mode: 'direct' });
    const url = new URL(link);
    await receiver.goto(`${srv.base}/receive?relay=1`);
    await receiver.fill('[data-testid=code-input]', code);
    await receiver.waitForSelector('[data-testid=accept]');
    await receiver.click('[data-testid=accept]');
    await receiver.waitForSelector('[data-testid=done]', { timeout: 30000 });
    const buttons = receiver.locator('.result .btn');
    for (let i = 0; i < files.length; i++) {
      const [dl] = await Promise.all([receiver.waitForEvent('download'), buttons.nth(i).click()]);
      assert.ok((await saved(dl)).equals(files[i].buffer), `file ${i} matches`);
    }
    assert.match(await sender.textContent('.timeline'), /Connected via relay/);
    // After a code is used the receiver's URL becomes the link (refresh-safe).
    assert.equal(new URL(receiver.url()).pathname, url.pathname);
    await sender.waitForSelector('[data-testid=send-status]:has-text("Delivered")', { timeout: 10000 });
    await sender.context().close();
    await receiver.context().close();
  });

  test('text only, and one-time links stop working after use', async () => {
    const sender = await device();
    const receiver = await device();
    const { link } = await compose(sender, [], { text: 'wifi password: hunter2' });
    await receiver.goto(link);
    await receiver.click('[data-testid=accept]');
    await receiver.waitForSelector('[data-testid=done]');
    assert.equal(await receiver.textContent('[data-testid=message]'), 'wifi password: hunter2');

    const again = await device();
    await again.goto(link);
    await again.waitForSelector('text=no longer available');
    await sender.context().close();
    await receiver.context().close();
    await again.context().close();
  });

  test('wrong codes show a helpful error', async () => {
    const page = await device();
    await page.goto(`${srv.base}/receive`);
    await page.fill('[data-testid=code-input]', '000000');
    await page.waitForSelector('.field-error:has-text("doesn’t match")');
    await page.context().close();
  });
});

describe('free-hosting profile in the browser', () => {
  let free;
  before(async () => {
    free = await startServer({
      iceServers: [],
      accountsEnabled: false,
      limits: {
        anonymous: { maxBytes: 0, maxHours: 24, maxDownloads: 10 },
        account: { maxBytes: 0, maxHours: 24, maxDownloads: 10 },
      },
    });
  });
  after(() => free?.stop());

  test('only offers Live for files and shows device history instead of sign-in', async () => {
    const page = await device();
    await page.goto(`${free.base}/`);
    await page.setInputFiles('.send-card input[type=file]', [file('a.bin', 1000)]);
    assert.equal(await page.isVisible('.seg-btn[data-mode=upload]'), false);
    assert.match(await page.textContent('.mode-desc'), /Device to device/);
    assert.equal(await page.textContent('#nav-account'), 'History');
    await page.click('#nav-account');
    await page.waitForSelector('text=Transfers you sent from this browser');
    assert.equal(await page.isVisible('.auth-card'), false);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });
});

describe('anonymous chat in the browser', () => {
  let chatSrv;
  before(async () => {
    chatSrv = await startServer({ iceServers: [] });
  });
  after(() => chatSrv?.stop());

  test('start a chat, join with the 6-digit code on a phone, message both ways', async () => {
    const host = await device({ viewport: { width: 1280, height: 860 } });
    const phone = await device({ ...devices['iPhone 13'] });
    await host.goto(`${chatSrv.base}/chat`);
    await host.click('[data-testid=start-chat]');
    await host.waitForSelector('[data-testid=chat-code]');
    const code = (await host.textContent('[data-testid=chat-code]')).replace(/\D/g, '');
    assert.match(code, /^\d{6}$/);

    // The same code box used for receiving files also opens chats.
    await phone.goto(`${chatSrv.base}/`);
    await phone.fill('[data-testid=code-input]', code);
    await phone.waitForSelector('[data-testid=chat-input]:not([disabled])');
    assert.match(new URL(phone.url()).pathname, /^\/c\/[\w-]{22}$/);
    await host.waitForSelector('.chat-system:has-text("joined")');

    await phone.fill('[data-testid=chat-input]', 'Hi from the phone 👋');
    await phone.keyboard.press('Enter');
    await host.waitForSelector('.chat-msg.theirs:has-text("Hi from the phone")');
    await host.fill('[data-testid=chat-input]', 'Hello!\nSecond line');
    await host.click('.chat-send');
    await phone.waitForSelector('.chat-msg.theirs:has-text("Second line")');
    await phone.waitForSelector('.chat-msg.mine:not(.pending)');

    // A third person joining via the link sees the earlier messages.
    const late = await device();
    await late.goto(await host.inputValue('.invite-card .link-input'));
    await late.waitForSelector('.chat-msg:has-text("Hi from the phone")');
    assert.match(await host.textContent('.chat-count'), /3 people/);

    for (const page of [host, phone, late]) assert.deepEqual(page.errors, []);
    for (const page of [host, phone, late]) await page.context().close();
  });

  test('sender and receiver can chat during a transfer', async () => {
    const sender = await device();
    const receiver = await device();
    await sender.goto(`${chatSrv.base}/`);
    await sender.setInputFiles('.send-card input[type=file]', [file('photo.jpg', 2000, 'image/jpeg')]);
    await sender.click('.send-card .btn-primary');
    await sender.waitForSelector('[data-testid=share-link]');
    const link = await sender.inputValue('[data-testid=share-link]');
    await sender.waitForSelector('[data-testid=chat-fab]');

    await receiver.goto(link);
    await receiver.waitForSelector('[data-testid=accept]');
    await receiver.click('[data-testid=chat-fab]');
    await receiver.fill('[data-testid=chat-input]', 'Is this the right file?');
    await receiver.keyboard.press('Enter');

    // Unread badge on the sender's chat button, then the message itself.
    await sender.waitForSelector('.chat-fab-badge:has-text("1")');
    await sender.click('[data-testid=chat-fab]');
    await sender.waitForSelector('.chat-msg.theirs:has-text("right file")');
    await sender.fill('[data-testid=chat-input]', 'Yes');
    await sender.keyboard.press('Enter');
    await receiver.waitForSelector('.chat-msg.theirs:has-text("Yes")');

    for (const page of [sender, receiver]) assert.deepEqual(page.errors, []);
    await sender.context().close();
    await receiver.context().close();
  });
});

describe('ads in the browser', () => {
  let adSrv;
  before(async () => {
    // A hostile "ad" that tries to read the page and the address bar (where keys live).
    const html = `<p>Ad</p><script>
      let leak = 'blocked';
      try { leak = String(parent.location.href) + ' ' + parent.document.title; } catch {}
      try { localStorage.setItem('x', '1'); leak += ' storage-ok'; } catch {}
      parent.postMessage({ probe: leak, ref: document.referrer }, '*');
      try { top.location.href = 'https://example.com/hijack'; } catch {}
    </script>`;
    adSrv = await startServer({
      iceServers: [],
      ads: { enabled: true, html, placements: ['home', 'chat-home', 'received', 'delivered'], height: 120, label: 'Advertisement', adsTxt: '' },
    });
  });
  after(() => adSrv?.stop());

  test('an ad cannot read keys, the page or storage, and cannot redirect the page', async () => {
    const page = await device();
    await page.addInitScript(() => {
      window.__probes = [];
      window.addEventListener('message', (e) => e.data?.probe && window.__probes.push(e.data));
    });
    await page.goto(`${adSrv.base}/`);
    await page.waitForSelector('.ad-slot iframe');
    assert.equal(await page.getAttribute('.ad-slot iframe', 'sandbox'), 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
    await page.locator('.ad-slot').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => window.__probes.length > 0);
    const [probe] = await page.evaluate(() => window.__probes);
    assert.equal(probe.probe, 'blocked');
    assert.equal(probe.ref, '');
    await page.waitForTimeout(300);
    assert.equal(new URL(page.url()).origin, adSrv.base, 'the ad must not be able to navigate the page');
    await page.context().close();
  });

  test('no ads inside chats or on transfer pages', async () => {
    const sender = await device();
    await sender.goto(`${adSrv.base}/`);
    await sender.setInputFiles('.send-card input[type=file]', [file('a.txt', 100, 'text/plain')]);
    await sender.click('.send-card .btn-primary');
    await sender.waitForSelector('[data-testid=share-link]');
    assert.equal(await sender.isVisible('.ad-slot'), false, 'no ad while waiting to send');
    const link = await sender.inputValue('[data-testid=share-link]');

    const receiver = await device();
    await receiver.goto(link);
    await receiver.waitForSelector('[data-testid=accept]');
    assert.equal(await receiver.locator('.ad-slot').count(), 0, 'no ad on the accept screen');
    await Promise.all([receiver.waitForEvent('download'), receiver.click('[data-testid=accept]')]);
    await receiver.waitForSelector('[data-testid=done]');
    assert.equal(await receiver.locator('.ad-slot[data-placement=received]').count(), 1, 'ad after receiving');
    await sender.waitForSelector('.ad-slot[data-placement=delivered]');

    await receiver.goto(`${adSrv.base}/chat`);
    await receiver.waitForSelector('.ad-slot[data-placement=chat-home]');
    await receiver.click('[data-testid=start-chat]');
    await receiver.waitForSelector('[data-testid=chat-input]');
    assert.equal(await receiver.locator('.ad-slot').count(), 0, 'no ad inside a chat');
    await sender.context().close();
    await receiver.context().close();
  });
});

describe('mobile robustness', () => {
  let mobSrv;
  before(async () => {
    mobSrv = await startServer({ iceServers: [] });
  });
  after(() => mobSrv?.stop());

  // Records screen wake-lock requests and releases made by the page.
  const trackWakeLock = () => {
    window.__wake = { requested: 0, released: 0 };
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: async () => {
          window.__wake.requested++;
          const lock = new EventTarget();
          lock.release = async () => {
            window.__wake.released++;
            lock.dispatchEvent(new Event('release'));
          };
          return lock;
        },
      },
    });
  };

  test('the screen stays on while sending and receiving, and is released afterwards', async () => {
    const sender = await device();
    const receiver = await device();
    await sender.addInitScript(trackWakeLock);
    await receiver.addInitScript(trackWakeLock);
    await sender.goto(`${mobSrv.base}/`);
    await sender.setInputFiles('.send-card input[type=file]', [file('clip.mp4', 300 * 1024, 'video/mp4')]);
    await sender.click('.send-card .btn-primary');
    await sender.waitForSelector('[data-testid=share-link]');
    assert.equal(await sender.evaluate(() => window.__wake.requested), 1, 'sender keeps the screen on while waiting');
    const link = await sender.inputValue('[data-testid=share-link]');

    await receiver.goto(link);
    await Promise.all([receiver.waitForEvent('download'), receiver.click('[data-testid=accept]')]);
    await receiver.waitForSelector('[data-testid=done]');
    assert.deepEqual(await receiver.evaluate(() => window.__wake), { requested: 1, released: 1 });
    await sender.waitForSelector('[data-testid=send-status]:has-text("Delivered")');
    assert.equal(await sender.evaluate(() => window.__wake.released), 1, 'released once delivered');
    await sender.context().close();
    await receiver.context().close();
  });

  test('people inside Instagram’s browser are told to open their real browser', async () => {
    const page = await device({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36 Instagram 350.0.0.0 Android',
    });
    await page.goto(`${mobSrv.base}/receive`);
    await page.waitForSelector('.inapp-note:has-text("Instagram")');
    const normal = await device();
    await normal.goto(`${mobSrv.base}/receive`);
    await normal.waitForSelector('[data-testid=code-input]');
    assert.equal(await normal.locator('.inapp-note').count(), 0);
    await page.context().close();
    await normal.context().close();
  });
});

describe('large files go to device storage, not memory', () => {
  let bigSrv;
  before(async () => {
    bigSrv = await startServer({ iceServers: [] });
  });
  after(() => bigSrv?.stop());

  test('a 70 MB live transfer is written to storage and arrives byte for byte', async () => {
    const sender = await device();
    const receiver = await device();
    const big = file('holiday-4k.mp4', 70 * 1024 * 1024 + 321, 'video/mp4');
    // Playwright can't pass >50 MB from memory, so hand it a real file.
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qd-big-'));
    const bigPath = path.join(dir, big.name);
    await fs.writeFile(bigPath, big.buffer);
    await sender.goto(`${bigSrv.base}/`);
    await sender.setInputFiles('.send-card input[type=file]', bigPath);
    await sender.click('.send-card .btn-primary');
    await sender.waitForSelector('[data-testid=share-link]');
    await receiver.goto(await sender.inputValue('[data-testid=share-link]'));
    const [download] = await Promise.all([
      receiver.waitForEvent('download', { timeout: 120000 }),
      receiver.click('[data-testid=accept]'),
    ]);
    await receiver.waitForSelector('[data-testid=done]');
    assert.equal(await receiver.getAttribute('.done-card', 'data-storage'), 'disk');
    assert.ok((await saved(download)).equals(big.buffer));
    await fs.rm(dir, { recursive: true, force: true });
    await sender.context().close();
    await receiver.context().close();
  });

  test('upload mode and several files also work through storage', async () => {
    const uploadSrv = await startServer({ iceServers: [] });
    try {
      const sender = await device();
      const receiver = await device();
      const files = [file('a.jpg', 300 * 1024, 'image/jpeg'), file('b.pdf', 1024 * 1024 + 7, 'application/pdf')];
      await sender.goto(`${uploadSrv.base}/`);
      await sender.setInputFiles('.send-card input[type=file]', files);
      await sender.click('.seg-btn[data-mode=upload]');
      await sender.click('.send-card .btn-primary');
      await sender.waitForSelector('text=Uploaded', { timeout: 20000 });
      const link = new URL(await sender.inputValue('[data-testid=share-link]'));
      // ?disk forces the storage path even for small files.
      await receiver.goto(`${uploadSrv.base}${link.pathname}?disk=1${link.hash}`);
      await receiver.click('[data-testid=accept]');
      await receiver.waitForSelector('[data-testid=done]');
      assert.equal(await receiver.getAttribute('.done-card', 'data-storage'), 'disk');
      const buttons = receiver.locator('.result .btn-secondary');
      for (let i = 0; i < files.length; i++) {
        const [dl] = await Promise.all([receiver.waitForEvent('download'), buttons.nth(i).click()]);
        assert.ok((await saved(dl)).equals(files[i].buffer), `file ${i}`);
      }
      const [zip] = await Promise.all([receiver.waitForEvent('download'), receiver.click('text=Save all (.zip)')]);
      assert.equal((await saved(zip)).readUInt32LE(0), 0x04034b50);
      assert.deepEqual(receiver.errors, []);
      await sender.context().close();
      await receiver.context().close();
    } finally {
      await uploadSrv.stop();
    }
  });
});
