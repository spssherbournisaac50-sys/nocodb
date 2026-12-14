import path from 'node:path';

const GiB = 1024 ** 3;

function num(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function bool(value, fallback) {
  if (value == null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

function iceServers(env) {
  if (env.ICE_SERVERS) {
    try {
      const parsed = JSON.parse(env.ICE_SERVERS);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      console.warn('[quickdrop] ICE_SERVERS is not valid JSON, falling back to defaults');
    }
  }
  const stun = (env.STUN_URLS ?? 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const servers = stun.length ? [{ urls: stun }] : [];
  if (env.TURN_URLS) {
    servers.push({
      urls: env.TURN_URLS.split(',').map((s) => s.trim()).filter(Boolean),
      username: env.TURN_USERNAME || undefined,
      credential: env.TURN_CREDENTIAL || undefined,
    });
  }
  return servers;
}

// The only places an ad may appear. Never inside a chat, never during a
// transfer, never on a page that is still waiting for the other device.
export const AD_PLACEMENTS = ['home', 'chat-home', 'received', 'delivered'];

function adsConfig(env) {
  const html = env.ADS_HTML || (env.ADS_HTML_BASE64 ? Buffer.from(env.ADS_HTML_BASE64, 'base64').toString('utf8') : '');
  const placements = (env.ADS_PLACEMENTS ?? AD_PLACEMENTS.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter((p) => AD_PLACEMENTS.includes(p));
  return {
    enabled: Boolean(html.trim()) && !bool(env.ADS_DISABLED, false) && placements.length > 0,
    html,
    placements,
    height: Math.min(Math.max(num(env.ADS_HEIGHT, 280), 50), 600),
    label: (env.ADS_LABEL || 'Advertisement').slice(0, 40),
    adsTxt: env.ADS_TXT || '',
  };
}

export function loadConfig(overrides = {}, env = process.env) {
  const base = {
    appName: env.APP_NAME || 'Switch Text',
    port: num(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    dataDir: path.resolve(env.DATA_DIR || './data'),
    // Set when running behind a reverse proxy / load balancer so client IPs and
    // https detection come from X-Forwarded-* headers.
    trustProxy: bool(env.TRUST_PROXY, false),
    // Optional accounts. Turn off on hosts without a persistent disk.
    accountsEnabled: bool(env.ACCOUNTS_ENABLED, true),
    signupEnabled: bool(env.SIGNUP_ENABLED, true),
    // Live transfers fall back to relaying encrypted frames through the server
    // when a direct WebRTC connection cannot be established.
    relayEnabled: bool(env.RELAY_ENABLED, true),
    storageQuotaBytes: num(env.STORAGE_QUOTA_GB, 50) * GiB,
    codeTtlMinutes: num(env.CODE_TTL_MINUTES, 60),
    // Live transfers end if the sender's tab stays disconnected this long.
    // Generous, because phones drop the connection while the sender switches
    // to WhatsApp & co. to share the code.
    hostGraceSeconds: num(env.HOST_GRACE_SECONDS, 600),
    sweepIntervalMs: num(env.SWEEP_INTERVAL_MS, 30_000),
    // Self-ping to stop free hosts from sleeping. KEEP_AWAKE=true uses the
    // address Render provides (RENDER_EXTERNAL_URL); KEEP_AWAKE_URL sets it directly.
    keepAwakeUrl: env.KEEP_AWAKE_URL || (bool(env.KEEP_AWAKE, false) ? env.RENDER_EXTERNAL_URL || '' : ''),
    keepAwakeMinutes: num(env.KEEP_AWAKE_MINUTES, 10),
    limits: {
      anonymous: {
        maxBytes: num(env.ANON_MAX_GB, 4) * GiB,
        maxHours: num(env.ANON_MAX_HOURS, 24),
        maxDownloads: num(env.ANON_MAX_DOWNLOADS, 10),
      },
      account: {
        maxBytes: num(env.USER_MAX_GB, 16) * GiB,
        maxHours: num(env.USER_MAX_HOURS, 168),
        maxDownloads: num(env.USER_MAX_DOWNLOADS, 100),
      },
    },
    chat: {
      enabled: bool(env.CHAT_ENABLED, true),
      maxRooms: num(env.CHAT_MAX_ROOMS, 1000),
      maxMembers: num(env.CHAT_MAX_MEMBERS, 50),
      // Rooms (and their encrypted history) are forgotten this long after the last person leaves.
      emptyRoomMinutes: num(env.CHAT_EMPTY_ROOM_MINUTES, 30),
      // New rooms one IP address may open per hour (stops room-flooding).
      roomsPerHourPerIp: num(env.CHAT_ROOMS_PER_HOUR_PER_IP, 60),
    },
    rateLimits: {
      createPerHour: num(env.RATE_CREATE_PER_HOUR, 120),
      codeFailuresPer10Min: num(env.RATE_CODE_FAILURES_PER_10MIN, 10),
      authPer10Min: num(env.RATE_AUTH_PER_10MIN, 20),
      socketsPerMinute: num(env.RATE_SOCKETS_PER_MIN, 60),
    },
    iceServers: iceServers(env),
    // Free TURN relay from Cloudflare (1,000 GB/month free): create a TURN key
    // in the Cloudflare dashboard (Realtime → TURN) and set both values.
    turn: {
      cloudflareKeyId: env.CLOUDFLARE_TURN_KEY_ID || '',
      cloudflareApiToken: env.CLOUDFLARE_TURN_API_TOKEN || '',
      cloudflareApiBase: (env.CLOUDFLARE_TURN_API_BASE || 'https://rtc.live.cloudflare.com').replace(/\/+$/, ''),
    },
    ads: adsConfig(env),
    contactEmail: env.CONTACT_EMAIL || '',
    // Public address used in link previews, robots.txt and the sitemap.
    // Render sets RENDER_EXTERNAL_URL automatically.
    publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, ''),
  };
  return {
    ...base,
    ...overrides,
    limits: { ...base.limits, ...(overrides.limits || {}) },
    rateLimits: { ...base.rateLimits, ...(overrides.rateLimits || {}) },
    chat: { ...base.chat, ...(overrides.chat || {}) },
    ads: { ...base.ads, ...(overrides.ads || {}) },
    turn: { ...base.turn, ...(overrides.turn || {}) },
  };
}
