/**
 * conversation view: render a session's transcript and let the user add a
 * follow-up. the follow-up is a normal dude2 run that resumes the same pi
 * session (via the desktop bridge), so the agent keeps the thread context.
 */

/** @param {HTMLElement} node @param {{session?: any, items?: any[]}|null} detail */
export function renderConversation(node, detail) {
  if (!node) return 0;
  const items = Array.isArray(detail?.items) ? detail.items : [];
  node.innerHTML = "";
  let shown = 0;
  for (const item of items) {
    // the system prompt is noise in a conversation view.
    if (item?.kind === "systemPrompt") continue;
    node.appendChild(renderItem(item));
    shown++;
  }
  if (shown === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "no conversation items yet.";
    node.appendChild(empty);
  }
  node.scrollTop = node.scrollHeight;
  return shown;
}

function renderItem(item) {
  const wrap = document.createElement("div");
  wrap.className = `conversation-item kind-${item?.kind ?? "unknown"} role-${item?.role ?? "none"}`;
  wrap.dataset.itemId = item?.id ?? "";

  const meta = document.createElement("div");
  meta.className = "conversation-meta";
  const who = item?.role ?? item?.kind ?? "";
  meta.textContent = item?.toolName ? `${who} · ${item.toolName}` : who;
  wrap.appendChild(meta);

  if (item?.kind === "toolCall") {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `tool call${item.isError ? " (error)" : ""}`;
    details.appendChild(summary);

    const args = document.createElement("pre");
    args.textContent = safeJson(item.arguments);
    details.appendChild(args);

    if (item.result?.preview) {
      const result = document.createElement("pre");
      result.className = "tool-result";
      result.textContent = item.result.preview;
      details.appendChild(result);
    }
    wrap.appendChild(details);
    return wrap;
  }

  const body = document.createElement("div");
  body.className = "conversation-body";
  const text = typeof item?.text === "string" ? item.text : "";
  if (text.trim()) {
    body.textContent = text;
  } else if (item?.thinking) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "thinking";
    const pre = document.createElement("pre");
    pre.textContent = item.thinking;
    details.append(summary, pre);
    body.appendChild(details);
  }
  wrap.appendChild(body);
  return wrap;
}

/** append streamed text to the live follow-up bubble. */
export function appendStream(container, text) {
  if (!container) return;
  container.hidden = false;
  container.textContent += text;
  container.scrollTop = container.scrollHeight;
}

/** clear the live follow-up bubble. */
export function resetStream(container) {
  if (!container) return;
  container.textContent = "";
  container.hidden = true;
}

function safeJson(value) {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value);
  }
}

/** sort items oldest -> newest without trusting the payload order. */
export function orderedItems(items) {
  return [...(items ?? [])].sort((a, b) => {
    const ta = Date.parse(String(a?.ts ?? "")) || 0;
    const tb = Date.parse(String(b?.ts ?? "")) || 0;
    return ta - tb;
  });
}
