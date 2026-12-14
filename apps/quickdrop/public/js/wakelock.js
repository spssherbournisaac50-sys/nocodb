// Keeps the screen on while a transfer needs this device. Phones suspend a page
// when the screen turns off, which would stop a live transfer. Browsers drop
// the lock when the tab is hidden, so it is taken again when the tab returns.
export function keepScreenOn() {
  if (!('wakeLock' in navigator)) return () => {};
  let lock = null;
  let active = true;
  const acquire = async () => {
    if (!active || lock || document.visibilityState !== 'visible') return;
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => {
        lock = null;
      });
      if (!active) lock.release().catch(() => {});
    } catch {
      // Not allowed (battery saver, iframe, etc.): carry on without it.
    }
  };
  const onVisibility = () => acquire();
  document.addEventListener('visibilitychange', onVisibility);
  acquire();
  return () => {
    if (!active) return;
    active = false;
    document.removeEventListener('visibilitychange', onVisibility);
    lock?.release().catch(() => {});
    lock = null;
  };
}
