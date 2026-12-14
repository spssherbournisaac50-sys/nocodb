# Switch Text

**Free, instant file and text transfer between any two devices.** No sign-up, no app, no email or phone number.
Pick files, then scan the **QR code** or type the **6-digit code** on the other device.

```
 Laptop                                   Phone
 ┌──────────────────────┐                 ┌───────────────────┐
 │ 1. Send              │   scan QR  or   │ 3. Receive        │
 │    Files & text      │ ──────────────▶ │    Accept → done  │
 │ 2. Connect           │  enter 482 913  │    live progress  │
 │    QR + 6-digit code │                 │                   │
 └──────────────────────┘                 └───────────────────┘
```

## Features

- **No login required.** An optional free account only raises the limits and keeps your history across devices.
- **QR code, link or six-digit one-time code.** The QR encodes a temporary transfer link. The code is short-lived, rate-limited and single-use.
- **Two delivery modes:**
  - **Live**: device to device over WebRTC, with no size limit and nothing stored. It falls back to an encrypted relay through the server if the two networks can't connect directly.
  - **Upload**: encrypted chunks are stored for up to 24 h (7 days with an account). The receiver can start downloading while the upload is still running.
- **Accept step.** The receiver sees what's coming (file names, sizes, message) before anything downloads.
- **Live progress on both screens**, with speed and time left. The sender also sees "Code entered on iPhone · Safari", "Delivered".
- **Files and text.** Send a message, link or Wi‑Fi password, alone or along with files.
- **Anonymous chat.**
  - Start a group chat and invite people with a QR code, a 6-digit code or a link, or chat with the other device during a transfer.
  - End-to-end encrypted, no account needed, random names like "Teal Otter".
  - Nothing is stored: a chat disappears 30 minutes after everyone leaves.
- **End-to-end encrypted.** AES-256-GCM in the browser, so the server only ever handles ciphertext.
- Image and video previews, "Save all" as a ZIP, an in-app QR scanner, drag & drop and paste.
- Installable as an app (PWA). Light and dark themes, responsive, accessible.

## Quick start

Requires **Node.js 22.5+** (it uses the built-in `node:sqlite`).

```bash
cd apps/quickdrop
npm install
npm start            # http://localhost:3000
```

Open `http://localhost:3000` in two browser windows (or two browsers) to try a transfer.

> **Testing with a phone?** Browsers only allow in-page encryption and the camera on **HTTPS** (or `localhost`),
> so `http://192.168.x.x:3000` won't work. Use a tunnel such as `cloudflared tunnel --url http://localhost:3000`
> or `ngrok http 3000`, or deploy it (below).

## How it works

| Step | What happens |
|---|---|
| Send | The browser generates a random 256-bit key and encrypts the file list and every 1 MiB (Upload) or 60 KiB (Live) chunk with AES-GCM. |
| QR / link | `https://your.site/r/<transfer-id>#<key>`. The key sits after `#`, which browsers never send to any server. |
| 6-digit code | The sender's browser picks the code and sends the server only `SHA-256(code)` plus the transfer key wrapped with a PBKDF2 key derived from the code. |
| Receive | The receiver claims the code (or opens the link), decrypts the file list, taps **Accept**, and the chunks are fetched (Upload) or streamed (Live) and decrypted locally. |
| Clean-up | One-time transfers are deleted right after delivery. Everything else is deleted when it expires. |

### Anonymous chat

| Piece | How it works |
|---|---|
| Room key | A random 256-bit AES-GCM key made in the creator's browser. The invite link is `/c/<room>#<key>`, so the key never reaches the server. |
| 6-digit code | Same scheme as transfers: the server stores a hash and the room key wrapped with the code. Chat and transfer codes share one namespace, so the same box opens either. |
| Messages and names | Each message, including the sender's chosen name, is encrypted with a fresh random IV. The server relays ciphertext and attaches only a random per-visit member ID and a timestamp. |
| Chat during a transfer | Both devices derive the same room and key from the transfer key (HKDF), so there's nothing to set up, and the chat link can't be used to recover the transfer key. |
| Storage | None on disk. The last 100 encrypted messages are kept in memory so late joiners can catch up, and are dropped 30 minutes after the room empties. |

Anyone in a room can read it and could pose under any name. It's a shared-key group chat, so share invites only with people you trust.

### Security model

- **QR code and link: zero-knowledge.** The key never reaches the server, so neither the server operator nor anyone who steals the storage can read your files or file names.
- **6-digit code: convenience with guardrails.** A six-digit code has only a million combinations, so it is protected by:
  - a short lifetime (`CODE_TTL_MINUTES`, default 60)
  - single use for one-time transfers
  - a per-IP limit on wrong guesses
  - a sender notification showing which device used the code

  While a code is active the server holds the key wrapped with it. That stops anyone who only has the storage, but not a malicious server operator. Once the code is used or expires, the wrapped key is deleted. For the strongest privacy, share the QR or link instead.
- **Live transfers** use app-level encryption on top of WebRTC's DTLS, so the relay fallback is still end-to-end encrypted.
- **Server hardening:**
  - a strict Content-Security-Policy, `Referrer-Policy: no-referrer` and no third-party scripts or trackers
  - CSRF protection: a custom header is required on every write
  - scrypt password hashing and HttpOnly session cookies
  - rate limits, size quotas and path-traversal checks

## Configuration

All settings are environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Where to listen |
| `DATA_DIR` | `./data` | SQLite database and encrypted chunks |
| `APP_NAME` | `Switch Text` | Brand name shown in the UI |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy, so the real client IP and HTTPS are detected |
| `ANON_MAX_GB` / `USER_MAX_GB` | `4` / `16` | Upload-mode size limit without / with an account. `0` turns off stored uploads, so files always go Live |
| `ACCOUNTS_ENABLED` | `true` | Offer optional accounts. Turn off on hosts without a persistent disk |
| `ANON_MAX_HOURS` / `USER_MAX_HOURS` | `24` / `168` | How long uploads are kept |
| `ANON_MAX_DOWNLOADS` / `USER_MAX_DOWNLOADS` | `10` / `100` | Max receivers per transfer |
| `STORAGE_QUOTA_GB` | `50` | Total disk space for active uploads |
| `KEEP_AWAKE` / `KEEP_AWAKE_URL` | off | Ping the site's own public address every `KEEP_AWAKE_MINUTES` (default 10) so free hosts don't sleep. `KEEP_AWAKE=true` uses Render's `RENDER_EXTERNAL_URL` |
| `CODE_TTL_MINUTES` | `60` | Lifetime of a 6-digit code (senders can create a new one) |
| `SIGNUP_ENABLED` | `true` | Allow creating accounts |
| `RELAY_ENABLED` | `true` | Relay Live transfers through the server when a direct connection fails |
| `STUN_URLS` | Google + Cloudflare STUN | Comma-separated STUN servers |
| `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN` | – | Cloudflare's free TURN relay (1,000 GB/month free). The server swaps the token for 24-hour credentials and gives them only to the two devices in a Live transfer |
| `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | – | Optional TURN server (e.g. coturn) for strict corporate networks |
| `ICE_SERVERS` | – | Full JSON `RTCIceServer[]` (overrides the STUN/TURN variables) |
| `CHAT_ENABLED` | `true` | Offer anonymous chat |
| `CHAT_MAX_ROOMS` / `CHAT_MAX_MEMBERS` | `1000` / `50` | Open chat rooms per server / people per room |
| `CHAT_EMPTY_ROOM_MINUTES` | `30` | How long an empty chat (and its encrypted history) is kept in memory |
| `CHAT_ROOMS_PER_HOUR_PER_IP` | `60` | New chat rooms one IP address may open per hour. Unused empty rooms are dropped after 2 minutes |
| `HOST_GRACE_SECONDS` | `600` | How long a Live transfer waits for a sender who switched apps or lost signal |
| `PUBLIC_URL` | Render's address | The site's public address, used for link previews, the sitemap and canonical links |
| `ADS_HTML` / `ADS_HTML_BASE64` | – | The ad network's banner code. Ads stay off without it |
| `ADS_PLACEMENTS` | all four | Comma-separated subset of `home`, `chat-home`, `received`, `delivered` |
| `ADS_HEIGHT` / `ADS_LABEL` | `280` / `Advertisement` | Slot height in pixels and the label shown above each ad |
| `ADS_TXT` | – | Contents served at `/ads.txt` |
| `ADS_DISABLED` | `false` | Turn ads off without removing the code |
| `CONTACT_EMAIL` | – | Shown on the privacy page |
| `RATE_CODE_FAILURES_PER_10MIN` | `10` | Wrong code attempts allowed per IP |
| `RATE_CREATE_PER_HOUR` | `120` | Transfers created per IP per hour |

## Relay for strict networks (TURN)

Some mobile carriers and office networks block direct device-to-device connections. Without help, those Live transfers fall back to passing through the Switch Text server, which is slower and counts against the host's bandwidth. A TURN relay fixes that, and Cloudflare offers one free for up to 1,000 GB a month:

1. Create a free account at **dash.cloudflare.com**, open **Realtime → TURN Server**, and **Create** a TURN key.
2. Copy the **Turn Token ID** and the **API Token**.
3. On Render, open the `switch-text` service and go to **Environment**. Add `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN`, then save.

The server log then shows `TURN relay ready via Cloudflare`. If Cloudflare is ever unreachable, transfers keep working through the built-in server relay.

## Large files on phones

Receiving large files (64 MB and up) writes each decrypted piece straight to the browser's private storage (the Origin Private File System) through a worker, instead of holding the file in memory. That keeps memory low even for multi-gigabyte videos on iPhones. A quick self-check runs first, and if private storage is unavailable or full, the app falls back to memory. Leftover files are cleaned up automatically. On iPhone and iPad, **Save to Photos** opens the share sheet, so photos and videos can go straight to the Photos app.

## Advertising (optional)

Switch Text can earn money from third-party ads, with no subscriptions or usage fees. An ad network sells the space to advertisers automatically, so nobody contacts you. Ads stay off until you add an ad network's code.

**Built-in safeguards** (covered by automated tests):

| Rule | How it's enforced |
|---|---|
| Ads can't read files, messages, codes or keys | Ad code runs only in an `<iframe sandbox>` without `allow-same-origin`, which gives it an opaque origin. It can't read the page, the address bar (where keys live after `#`), storage or cookies. The app pages keep a strict CSP that blocks third-party scripts. |
| No redirects, pop-ups over the page or dialogs | The sandbox leaves out `allow-top-navigation` and `allow-modals`. Clicks may only open a new tab. |
| Only in calm places | Fixed allow-list: `home`, `chat-home`, `received` (after a download) and `delivered` (after sending). Never inside a chat, on the accept screen or during a transfer. |
| Clearly labelled | Each slot shows an "Advertisement" label and has a fixed height, so the layout can't jump. |
| Off switch | Remove `ADS_HTML` or set `ADS_DISABLED=true`. |

**To turn ads on:**
1. Create a publisher account with an ad network and get its **banner ad code** (an HTML snippet).
2. On Render, open the `switch-text` service and go to **Environment**. Add `ADS_HTML` with the snippet, plus `ADS_TXT` if the network gives you an ads.txt line. Save, and the site redeploys.
3. In the network's dashboard, block the ad categories you don't want (for example gambling, adult or dating).

**Choosing a network:** pick one whose banner code works inside an iframe. Networks that need their script on the page itself, such as Google AdSense, probably won't serve inside the sealed frame. That trade-off is deliberate: it keeps everyone's files and chats private. Payouts, minimum traffic and approval rules vary by network.

The privacy page (`/privacy`) gains an advertising section automatically once ads are on.

## Install as an app

Switch Text is an installable web app (PWA). It gets a home-screen icon, opens full screen and has an offline page, with no app store needed:

- **Android (Chrome, Samsung Internet, Edge):** tap **Install app** on the home page, or **⋮ → Install app**.
- **iPhone / iPad:** open the site in Safari, tap **Share → Add to Home Screen**. The **Install app** button shows these steps.
- **Computers (Chrome, Edge):** click the install icon in the address bar, or the **Install app** button.

### App stores

Publishing in the stores isn't free:

| Store | Cost | Notes |
|---|---|---|
| Google Play | $25 once | The PWA can be wrapped as an Android app (Trusted Web Activity) with [PWABuilder](https://www.pwabuilder.com) or Bubblewrap. |
| Apple App Store | $99 a year | Needs a native wrapper and review. Apple often rejects apps that are mainly a website (guideline 4.2). |
| Samsung Galaxy Store and other Android stores | free account | Accept the same Android package as Google Play. |

## Deploy for free on Render

[Render](https://render.com) runs Switch Text for free, with HTTPS and an `onrender.com` address included.
The repository root contains a ready-made [`render.yaml`](../../render.yaml).

1. Sign up at **render.com** with your GitHub account. No credit card is needed.
2. In the dashboard, choose **New → Blueprint**, connect this repository, and pick the branch that contains Switch Text.
3. Click **Apply**. After the first build (a few minutes) your site is live at `https://quickdrop-….onrender.com`.

If the Blueprint option isn't offered, create the service by hand under **New → Web Service**:

| Field | Value |
|---|---|
| Branch | the branch with Switch Text |
| Root Directory | `apps/quickdrop` |
| Language | Node |
| Build Command | `npm ci --omit=dev --ignore-scripts` |
| Start Command | `npm start` |
| Instance Type | Free |
| Environment | `NODE_VERSION=22`, `TRUST_PROXY=true`, `ANON_MAX_GB=0`, `USER_MAX_GB=0`, `ACCOUNTS_ENABLED=false` |
| Health Check Path (Advanced) | `/healthz` |

**What the free plan means for Switch Text:**

- **Files go Live** (device to device). There's no size limit, and file data uses none of Render's bandwidth unless the encrypted relay fallback is needed. Text messages still work.
- **Stored uploads and accounts are off** (`ANON_MAX_GB=0`, `ACCOUNTS_ENABLED=false`). Free services have no persistent disk and are wiped whenever they sleep or restart.
- **Never sleeps.** Free services normally sleep after about 15 idle minutes. With `KEEP_AWAKE=true` (already in `render.yaml`), the server requests its own public `/healthz` every 10 minutes, so Render sees regular traffic. Running around the clock uses about 744 of the 750 free instance hours a month, so it only fits one always-on free service per workspace.
- **Outgoing bandwidth is capped at 5 GB a month** (reported for workspaces since Render's 2026 pricing change). Without a card on file, Render pauses the service instead of charging you. Check Render's pricing page for the current numbers.

When you outgrow this, move to a host with a persistent disk (e.g. a small VPS with the Docker setup below), then turn Upload mode and accounts back on.

## Deploy anywhere else

Any host that runs Docker (or Node 22) **and supports WebSockets** works: a small VPS, Fly.io, Render, Railway and so on.
You need **HTTPS** and a **persistent disk** mounted at `DATA_DIR` for Upload mode.

**Docker + automatic HTTPS (Caddy):**

```bash
cd apps/quickdrop
DOMAIN=drop.example.com docker compose up -d
```

**Plain Docker:**

```bash
docker build -t quickdrop apps/quickdrop
docker run -d -p 3000:3000 -v quickdrop-data:/data -e TRUST_PROXY=true quickdrop
```

Put it behind any HTTPS reverse proxy (Caddy, nginx, Cloudflare) that forwards WebSocket upgrades on `/ws`.

### Scaling worldwide

A single instance handles a lot, because Live transfers go device to device and only signaling touches the server. To grow further:

1. Put a CDN in front for the static files. API, chunk and `/ws` traffic must reach the origin.
2. Add TURN servers in a few regions, so strict networks still get fast direct connections.
3. To run several instances: move chunks to object storage (S3/R2) and the rate limits and signaling rooms to Redis. Everything is isolated behind `ChunkStore`, `RateLimiter` and `SignalingHub`.

## Development

```bash
npm run dev          # auto-restart on changes
npm test             # unit + API tests (node:test)
npm run test:e2e     # real browser tests with Playwright + Chromium
```

The browser tests run two independent browsers as the sending and receiving devices. They cover:

- Upload mode received with the code on an emulated iPhone
- Live mode over real WebRTC
- The relay fallback
- Text-only transfers and one-time expiry

Each test checks the received files byte for byte.

```
apps/quickdrop
├── server/            Node.js server (no framework)
│   ├── app.js         HTTP routes, security headers, wiring
│   ├── transfers.js   transfers, chunks, codes, downloads, expiry
│   ├── signaling.js   WebSocket pairing, WebRTC signaling, encrypted relay
│   ├── chat.js        anonymous chat rooms (in memory, ciphertext only)
│   ├── auth.js        optional accounts (scrypt + sessions)
│   ├── storage.js     encrypted chunk storage on disk
│   └── db.js          SQLite schema (node:sqlite)
├── public/            static web app, no build step
│   ├── js/shared/     crypto, codes, chunking, zip (also used by the tests)
│   ├── js/send.js     send page and share panel
│   ├── js/receive.js  receive page: code, QR scan, accept, download
│   ├── js/chat.js     chat window, chat page, invite panel, transfer chat
│   ├── js/ads.js      sandboxed ad slots
│   └── js/transport.js  WebRTC data channel + relay fallback
└── test/              unit, API and browser tests
```

## Roadmap ideas

- Stream very large files straight to disk on mobile (service worker / File System Access).
- Password-authenticated key exchange (PAKE) for 6-digit codes, so even the server can't use an active code.
- More languages, a share-sheet target for the installed app, and password reset by email.
