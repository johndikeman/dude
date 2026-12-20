/** rating/annotation controls; saves through the reviewer api. */

import { reviewerCommand } from "../api.js";
import { burstOnSave } from "../juice.js";

export function renderRating(node, value, onPick) {
  if (!node) return;
  node.innerHTML = "";
  for (let i = 1; i <= 10; i++) {
    const b = document.createElement("button");
    b.textContent = String(i);
    b.className = i === value ? "rating active" : "rating";
    b.addEventListener("click", () => onPick?.(i));
    node.appendChild(b);
  }
}

export async function saveSessionRating(sessionId, rating, { enabled = true } = {}) {
  const result = await reviewerCommand("rate_session", { sessionId, rating });
  burstOnSave(document.querySelector(`[data-session-id="${sessionId}"] .rating.active`), enabled);
  return result;
}

export async function saveItemAnnotation(sessionId, itemId, annotation) {
  return reviewerCommand("annotate_item", { sessionId, itemId, ...annotation });
}

export async function markReviewed(sessionId) {
  return reviewerCommand("rate_session", { sessionId, reviewed: true });
}
