// Ad slots. The ad itself loads in an iframe sandboxed WITHOUT
// allow-same-origin, so it runs in an opaque origin: it can't read this page,
// the URL (where transfer and chat keys live after the #), storage or cookies.
// Without allow-top-navigation and allow-modals it also can't redirect the page
// or pop up dialogs. Clicks may open a new tab only.
import { h } from './ui.js';

export function adSlot(app, placement) {
  const ads = app.config.ads;
  if (!ads || !ads.placements.includes(placement)) return null;
  const frame = h('iframe', {
    class: 'ad-frame',
    src: `/ads/frame?slot=${encodeURIComponent(placement)}`,
    title: ads.label,
    loading: 'lazy',
    referrerpolicy: 'no-referrer',
    sandbox: 'allow-scripts allow-popups allow-popups-to-escape-sandbox',
    scrolling: 'no',
  });
  frame.style.height = `${ads.height}px`;
  return h('aside', { class: 'ad-slot', 'aria-label': ads.label, dataset: { placement } }, h('span', { class: 'ad-label' }, ads.label), frame);
}
