/** deterministic seeded scatter of local "QT pics" (no CDN fetches). */

function rng(seed) {
  let x = (Number(seed) || 1) >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 100000) / 100000;
  };
}

/**
 * stable scatter for identical seeds; empty image list disables the layer.
 * @param {{ seed?: number, images?: string[], count?: number }} args
 */
export function scatterQtPics({ seed = 1, images = [], count = 6 } = {}) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const cap = Math.max(0, Math.min(Number(count) || 0, images.length * 3));
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < cap; i++) {
    out.push({
      src: images[i % images.length],
      x: Math.round(rand() * 88) + 2,
      y: Math.round(rand() * 82) + 4,
      rotate: Math.round((rand() * 20 - 10) * 10) / 10,
      scale: Math.round((0.72 + rand() * 0.5) * 100) / 100,
    });
  }
  return out;
}

export function scatterQtLayer({ layer, seed, images, count }) {
  if (!layer) return [];
  const items = scatterQtPics({ seed, images, count });
  layer.innerHTML = "";
  for (const item of items) {
    const img = document.createElement("img");
    img.className = "qt-pic";
    img.src = item.src;
    img.alt = "";
    img.style.left = `${item.x}%`;
    img.style.top = `${item.y}%`;
    img.style.transform = `rotate(${item.rotate}deg) scale(${item.scale})`;
    layer.appendChild(img);
  }
  return items;
}

export function parallaxQt(layer, scrollY = 0, enabled = true) {
  if (!layer || !enabled) return;
  const pics = layer.querySelectorAll(".qt-pic");
  pics.forEach((/** @type {any} */ pic, i) => {
    pic.style.setProperty("--qt-parallax", `${Math.round(Math.sin((scrollY + i * 60) / 180) * 6)}px`);
  });
}
