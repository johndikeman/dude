/** thin api wrapper; tauri commands in the packaged app, fetch in dev/browser. */

function invoke() {
  return globalThis.__TAURI__?.core?.invoke ?? globalThis.__TAURI__?.invoke ?? null;
}

async function command(name, args) {
  const fn = invoke();
  if (fn) return fn(name, args);
  const res = await fetch(`/api/${name}`, {
    method: args?.body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: args?.body ? JSON.stringify(args.body) : undefined,
  });
  if (!res.ok) throw new Error(`${name}: ${res.status}`);
  return res.json();
}

export function reviewerCommand(name, args) {
  return command(name, args);
}

export async function health() {
  return command("health");
}

/**
 * POST /api/quick and yield NDJSON events. `endpoint` is the bridge base.
 * @param {{ endpoint: string, prompt: string, token?: string|null, signal?: AbortSignal, parentRunId?: string|null, resume?: boolean }} args
 */
export async function* quickStream({ endpoint, prompt, token = null, signal = null, parentRunId = null, resume = false }) {
  const res = await fetch(`${endpoint.replace(/\/$/, "")}/api/quick`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ prompt, ...(parentRunId ? { parentRunId } : {}), ...(resume ? { resume: true } : {}) }),
    signal,
  });
  if (!res.ok) throw new Error(`quick: ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) yield JSON.parse(line);
    }
  }
  if (buffer.trim()) yield JSON.parse(buffer);
}
