/** "the juice" = motion/interaction polish. every effect is skippable. */

function gsap() {
  return globalThis.gsap ?? null;
}

export function initJuice({ reducedMotion = false } = {}) {
  return { enabled: !reducedMotion, reducedMotion };
}

export function onCardActive(el, { enabled = true } = {}) {
  if (!el || !enabled) return;
  const g = gsap();
  if (!g?.fromTo) return;
  g.fromTo(el, { scale: 0.94, opacity: 0.55 }, { scale: 1, opacity: 1, duration: 0.28, ease: "power2.out", overwrite: "auto" });
}

export function onQuickDelta(node, enabled = true) {
  if (!node || !enabled) return;
  const g = gsap();
  if (!g?.from) return;
  g.from(node, { opacity: 0.35, y: 4, duration: 0.16, ease: "none", overwrite: "auto" });
}

export function burstOnSave(target, enabled = true) {
  if (!target || !enabled || globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
  const g = gsap();
  if (!g?.fromTo) return;
  g.fromTo(target, { scale: 0.86 }, { scale: 1.12, yoyo: true, repeat: 1, duration: 0.12, ease: "power1.inOut" });
}
