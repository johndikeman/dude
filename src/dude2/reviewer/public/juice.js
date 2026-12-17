/**
 * juice.js — the GSAP polish pass. vendored GSAP core only (public/vendor).
 * every effect is guarded by juiceEnabled, fire-and-forget, cancellable, and
 * never blocks a rating POST. reduced-motion or ?juice=off disables it.
 */
import { juiceEnabled, annotationSheetOffset } from "./shared.js";

const params = new URLSearchParams(location.search);
const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
const enabled = juiceEnabled({ reducedMotion, juiceParam: params.get("juice") });
const gsap = /** @type {{gsap?: unknown}} */ (window).gsap ?? null;
let animations = [];
let screenTween = null;

function track(anim) {
  if (anim) animations.push(anim);
  return anim;
}

export function initJuice() {
  if (!enabled || !gsap) return false;
  document.documentElement.dataset.juice = "on";
  return true;
}

export function onListReveal(rows) {
  if (!enabled || !gsap || !rows?.length) return;
  track(gsap.from(rows, { y: 14, opacity: 0, duration: 0.35, stagger: 0.035, ease: "power2.out", overwrite: true }));
}

export function onRatingBadgePop(el) {
  if (!enabled || !gsap || !el) return;
  track(gsap.fromTo(el, { scale: 0.6 }, { scale: 1, duration: 0.45, ease: "back.out(2.2)" }));
}

export function onCardActive(el) {
  if (!enabled || !gsap || !el) return;
  const bits = el.querySelectorAll(".card-kicker, .card-title, .card-body, .result-box");
  if (!bits.length) return;
  track(gsap.fromTo(bits, { y: 10, opacity: 0.25 }, { y: 0, opacity: 1, duration: 0.32, stagger: 0.04, ease: "power2.out", overwrite: true }));
}

// the sheet is pinned to the right edge, so hiding it off the left means
// moving it by the whole viewport, not just its own width (matters on wide
// screens where the sheet is only 480px wide).
const edgeX = (el) => window.innerWidth || el?.offsetWidth || 320;

/**
 * swing the annotation sheet in from the edge opposite the swipe. `direction`
 * names the gesture, not the edge: a right swipe pulls the sheet in from the
 * left so it travels right with the finger; left (keyboard/future) mirrors it.
 * the small rotation is what makes it read as a swing, not a slide.
 */
/**
 * @param {HTMLElement} el
 * @param {{ direction?: string, strength?: number }} [opts]
 */
export function onAnnotationOpen(el, { direction = "right", strength = 1 } = {}) {
  if (!enabled || !gsap || !el) return null;
  const viewport = edgeX(el);
  const fromRight = direction === "left";
  const startX = annotationSheetOffset(0, { direction, viewport });
  const bits = el.querySelectorAll("h2, .rating-row, .tag-row, textarea, .drawer-actions");
  gsap.killTweensOf([el, ...bits]);
  gsap.set(el, { transformOrigin: fromRight ? "right center" : "left center" });
  const tl = gsap.timeline();
  tl.fromTo(
    el,
    { x: startX, rotation: (fromRight ? 1 : -1) * 3 * strength, opacity: 0.55 },
    { x: 0, rotation: 0, opacity: 1, duration: 0.42, ease: "back.out(1.55)", overwrite: true },
  );
  if (bits.length) {
    tl.fromTo(bits, { x: (fromRight ? 1 : -1) * 18, opacity: 0 }, { x: 0, opacity: 1, duration: 0.3, stagger: 0.025, ease: "power2.out" }, 0.06);
  }
  track(tl);
  return tl;
}

/**
 * slide the sheet back out, then hide it. `direction` names the edge it exits
 * toward: "left" retraces the right-swipe entry, "right" dismisses forward.
 */
/**
 * @param {HTMLElement} el
 * @param {{ direction?: string, onComplete?: () => void }} [opts]
 */
export function onAnnotationClose(el, { direction = "right", onComplete } = {}) {
  if (!enabled || !gsap || !el) {
    onComplete?.();
    return null;
  }
  const viewport = edgeX(el);
  const exitRight = direction !== "left";
  const exitX = annotationSheetOffset(0, { direction: exitRight ? "left" : "right", viewport });
  gsap.killTweensOf(el);
  gsap.set(el, { transformOrigin: exitRight ? "right center" : "left center" });
  const tl = gsap.to(el, {
    x: exitX,
    rotation: exitRight ? 2 : -2,
    opacity: 0,
    duration: 0.22,
    ease: "power2.in",
    onComplete,
  });
  track(tl);
  return tl;
}

const clamp01 = (n) => Math.min(1, Math.max(0, Number(n) || 0));

/**
 * live-follow while the card track is dragged right. `progress` 0 = fully
 * hidden off the left edge, 1 = fully open. Called on every pointermove so
 * the sheet tracks the finger instead of jumping in after the gesture ends.
 */
export function onAnnotationTrackOpen(el, progress = 0) {
  if (!enabled || !gsap || !el) return;
  const t = clamp01(progress);
  gsap.killTweensOf(el);
  gsap.set(el, {
    transformOrigin: "left center",
    x: annotationSheetOffset(t, { direction: "right", viewport: edgeX(el) }),
    rotation: -(1 - t) * 3,
    opacity: 0.35 + 0.65 * t,
  });
}

/**
 * live-follow while an open sheet is dragged left. `progress` 0 = open,
 * 1 = fully off the left edge. swiping left pushes the menu back/out.
 */
export function onAnnotationTrackClose(el, progress = 0) {
  if (!enabled || !gsap || !el) return;
  const t = clamp01(progress);
  gsap.killTweensOf(el);
  gsap.set(el, {
    transformOrigin: "left center",
    x: annotationSheetOffset(1 - t, { direction: "right", viewport: edgeX(el) }),
    rotation: -t * 2,
    opacity: 1 - 0.65 * t,
  });
}

/**
 * settle a partially dragged sheet. `open` snaps it back to rest; otherwise
 * it continues off the left edge (the edge it was pulled in from) and calls
 * onComplete.
 */
/**
 * @param {HTMLElement} el
 * @param {{ open?: boolean, onComplete?: () => void }} [opts]
 */
export function onAnnotationSnap(el, { open = true, onComplete } = {}) {
  if (!enabled || !gsap || !el) {
    if (!open) onComplete?.();
    return null;
  }
  gsap.killTweensOf(el);
  gsap.set(el, { transformOrigin: "left center" });
  const tl = gsap.to(el, {
    x: open ? 0 : annotationSheetOffset(0, { direction: "right", viewport: edgeX(el) }),
    rotation: open ? 0 : -3,
    opacity: open ? 1 : 0,
    duration: open ? 0.24 : 0.2,
    ease: open ? "power2.out" : "power2.in",
    onComplete: open ? undefined : onComplete,
  });
  track(tl);
  return tl;
}

export function onCostTick(el, from, to, formatter) {
  if (!enabled || !gsap || !el) {
    if (el && formatter) el.textContent = formatter(to);
    return;
  }
  const box = { v: Number(from) || 0 };
  track(
    gsap.to(box, {
      v: Number(to) || 0,
      duration: 0.5,
      ease: "power2.out",
      onUpdate: () => { if (formatter) el.textContent = formatter(box.v); },
    }),
  );
}

/**
 * one subtle particle burst per session rating save. tiny custom emitter on
 * top of GSAP core (no plugin). anchored to the rating control.
 */
export function onSessionRated(anchor) {
  if (!enabled || !gsap || !anchor) return;
  const rect = anchor.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const colors = ["#6ee7ff", "#42d392", "#ffb454", "#9b8cff"];
  for (let i = 0; i < 22; i++) {
    const dot = document.createElement("span");
    dot.className = "juice-particle";
    dot.style.cssText = `position:fixed;z-index:40;pointer-events:none;left:${cx}px;top:${cy}px;width:6px;height:6px;border-radius:999px;background:${colors[i % colors.length]};`;
    document.body.appendChild(dot);
    const angle = (Math.PI * 2 * i) / 22 + Math.random() * 0.4;
    const dist = 40 + Math.random() * 90;
    track(
      gsap.to(dot, {
        x: Math.cos(angle) * dist,
        y: Math.sin(angle) * dist + 28,
        opacity: 0,
        scale: 0.2,
        duration: 0.6 + Math.random() * 0.45,
        ease: "power2.out",
        onComplete: () => dot.remove(),
      }),
    );
  }
}


/**
 * slide between the list and review screens. forward = new screen enters
 * from the right; back = new screen enters from the left. returns the
 * timeline so callers can skip the fallback hidden-toggle when juice is on.
 */
/**
 * @param {HTMLElement} fromEl
 * @param {HTMLElement} toEl
 * @param {{ direction?: string, onComplete?: () => void }} [opts]
 */
export function onScreenTransition(fromEl, toEl, { direction = "forward", onComplete } = {}) {
  if (!enabled || !gsap || !fromEl || !toEl) return null;
  screenTween?.kill();
  screenTween = null;
  const dir = direction === "back" ? -1 : 1;
  fromEl.classList.remove("hidden");
  toEl.classList.remove("hidden");
  gsap.set(fromEl, { xPercent: 0, opacity: 1 });
  gsap.set(toEl, { xPercent: dir * 22, opacity: 0 });
  const tl = gsap.timeline({
    onComplete: () => {
      fromEl.classList.add("hidden");
      gsap.set([fromEl, toEl], { clearProps: "transform,opacity" });
      screenTween = null;
      onComplete?.();
    },
  });
  tl.to(fromEl, { xPercent: -dir * 12, opacity: 0, duration: 0.28, ease: "power2.in" }, 0)
    .to(toEl, { xPercent: 0, opacity: 1, duration: 0.34, ease: "power3.out" }, 0.03);
  screenTween = tl;
  return tl;
}

export function killAnimations() {
  screenTween?.kill?.();
  screenTween = null;
  for (const a of animations) a?.kill?.();
  animations = [];
}
