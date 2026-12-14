// TURN relay credentials for Live transfers.
//
// Some networks (common on mobile carriers) block direct device-to-device
// connections. A TURN server relays the already end-to-end encrypted data
// instead. With Cloudflare's TURN service, the server swaps its long-term API
// token for short-lived credentials, which are then handed only to the two
// devices taking part in a transfer, never embedded in the page.

const TTL_SECONDS = 24 * 3600;
const REFRESH_BEFORE_MS = 2 * 3600_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

export class TurnProvider {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.cached = null; // { servers, expiresAt }
    this.inflight = null;
    this.failedAt = 0;
  }

  get enabled() {
    const { cloudflareKeyId, cloudflareApiToken } = this.config.turn;
    return Boolean(cloudflareKeyId && cloudflareApiToken);
  }

  // STUN from the config plus fresh TURN credentials when available.
  async iceServers() {
    const base = this.config.iceServers;
    if (!this.enabled) return base;
    const turn = await this.#turnServers();
    return turn.length ? [...base, ...turn] : base;
  }

  async #turnServers() {
    const now = Date.now();
    if (this.cached && this.cached.expiresAt - REFRESH_BEFORE_MS > now) return this.cached.servers;
    if (now - this.failedAt < RETRY_AFTER_FAILURE_MS) return this.cached?.expiresAt > now ? this.cached.servers : [];
    this.inflight ??= this.#fetch().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async #fetch() {
    const { cloudflareKeyId, cloudflareApiToken, cloudflareApiBase } = this.config.turn;
    const url = `${cloudflareApiBase}/v1/turn/keys/${encodeURIComponent(cloudflareKeyId)}/credentials/generate-ice-servers`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloudflareApiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: TTL_SECONDS }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Cloudflare answered HTTP ${res.status}`);
      const servers = normalize((await res.json())?.iceServers);
      if (!servers.length) throw new Error('Cloudflare returned no TURN servers');
      const first = !this.cached;
      this.cached = { servers, expiresAt: Date.now() + TTL_SECONDS * 1000 };
      this.failedAt = 0;
      if (first) this.logger.log(`[quickdrop] TURN relay ready via Cloudflare (${servers.length} server entr${servers.length === 1 ? 'y' : 'ies'})`);
      return servers;
    } catch (err) {
      this.failedAt = Date.now();
      this.logger.warn(`[quickdrop] TURN relay unavailable: ${err.message}`);
      return this.cached?.expiresAt > Date.now() ? this.cached.servers : [];
    }
  }
}

// Accepts the documented array form and the older single-object form, keeps
// only entries with credentials, and drops port-53 URLs that browsers can't use.
export function normalize(iceServers) {
  const list = Array.isArray(iceServers) ? iceServers : iceServers ? [iceServers] : [];
  const out = [];
  for (const entry of list) {
    if (!entry?.username || !entry?.credential) continue;
    const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls])
      .filter((u) => typeof u === 'string' && /^turns?:/.test(u))
      .filter((u) => !/:53(\?|$)/.test(u));
    if (urls.length) out.push({ urls, username: entry.username, credential: entry.credential });
  }
  return out;
}
