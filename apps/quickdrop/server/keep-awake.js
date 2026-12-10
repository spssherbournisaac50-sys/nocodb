// Keeps a free-tier host (such as Render's free plan, which sleeps after about
// 15 idle minutes) awake by requesting the site's public health check every few
// minutes. The request leaves the server and comes back in through the host's
// public address, so the host counts it as visitor traffic.
export function startKeepAwake({ url, intervalMinutes = 10, logger = console }) {
  if (!url) return () => {};
  let target;
  try {
    target = new URL('/healthz', url);
    if (!/^https?:$/.test(target.protocol)) throw new Error('not http(s)');
  } catch {
    logger.warn(`[quickdrop] keep-awake disabled: invalid URL "${url}"`);
    return () => {};
  }

  let healthy = false;
  const ping = async () => {
    try {
      const res = await fetch(target, {
        headers: { 'User-Agent': 'keep-awake' },
        signal: AbortSignal.timeout(20_000),
      });
      await res.arrayBuffer();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!healthy) logger.log(`[quickdrop] keep-awake: pinging ${target.href} every ${intervalMinutes} min`);
      else logger.log('[quickdrop] keep-awake: ok');
      healthy = true;
    } catch (err) {
      healthy = false;
      logger.warn(`[quickdrop] keep-awake ping failed: ${err.message}`);
    }
  };

  const first = setTimeout(ping, Math.min(30_000, intervalMinutes * 60_000));
  const timer = setInterval(ping, intervalMinutes * 60_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
