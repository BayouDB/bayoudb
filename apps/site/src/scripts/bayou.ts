// Blit one native-resolution water cel, never a screen-sized landscape.
// CSS handles the wildlife, boat and radio; all layers share the scene switch.
export function animateBayou(hero: HTMLElement) {
  const canvas = hero.querySelector<HTMLCanvasElement>('.water')!;
  const toggle = hero.querySelector<HTMLButtonElement>('#motion')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const atlas = new Image();
  const ctx = canvas.getContext('2d');
  // Keep the canvas and poster on the same pixel grid at fractional zoom.
  // Only the water below the bank is painted. The sky stays transparent.
  const { width } = canvas;
  const height = Number(canvas.dataset.celHeight);
  let enabled = !reduced.matches, visible = false, ready = false;
  let raf = 0, elapsed = 0, previous: number | undefined, painted = -1;

  function tick(now: number) {
    elapsed += previous === undefined ? 0 : now - previous;
    previous = now;
    const cols = atlas.naturalWidth / width;
    const count = cols * atlas.naturalHeight / height;
    const frame = Math.floor(elapsed * 30 / 1000) % count;
    if (frame !== painted) {
      ctx!.drawImage(atlas, (frame % cols) * width, Math.floor(frame / cols) * height,
        width, height, 0, canvas.height - height, width, height);
      painted = frame;
    }
    raf = requestAnimationFrame(tick);
  }

  function sync() {
    const running = enabled && visible && !document.hidden;
    hero.classList.toggle('playing', running);
    toggle.textContent = enabled ? 'Ⅱ  Pause scene' : '▷  Play scene';
    // The complete still (including the wildlife) needs neither JS nor an atlas.
    if (running && ctx && !atlas.src) atlas.src = canvas.dataset.atlas!;
    if (running && ready && !raf) raf = requestAnimationFrame(tick);
    if (!running && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
      previous = undefined; // resume here, don't catch up on time spent paused
    }
  }

  atlas.onload = () => { ready = true; sync(); };
  toggle.hidden = false;
  toggle.addEventListener('click', () => { enabled = !enabled; sync(); });
  reduced.addEventListener('change', () => { enabled = !reduced.matches; sync(); });
  document.addEventListener('visibilitychange', sync);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); }).observe(hero);
  sync();
}
