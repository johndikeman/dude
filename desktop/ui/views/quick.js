/** compact quick view: input now, stream a normal dude2 run, expand to full. */

import { quickStream } from "../api.js";
import { onQuickDelta } from "../juice.js";

export function openQuick(root) {
  root?.classList.remove("hidden");
}

export async function submitPrompt({ endpoint, prompt, output, token = null, enabled = true, onRun = null, onDone = null, signal = null, parentRunId = null, resume = false }) {
  if (!prompt?.trim()) return null;
  if (output) output.textContent = "";
  let runId = null;
  for await (const event of quickStream({ endpoint, prompt, token, signal, parentRunId, resume })) {
    if (event.type === "run") {
      runId = event.runId;
      onRun?.(runId);
    } else if (event.type === "delta") {
      if (output) {
        output.hidden = false;
        output.textContent += event.text;
        onQuickDelta(output, enabled);
      }
    } else if (event.type === "error") {
      if (output) output.textContent += `\n[error] ${event.message}`;
    } else if (event.type === "done") {
      onDone?.(runId);
      break;
    }
  }
  return runId;
}

export async function openFullUi(runId) {
  const fn = globalThis.__TAURI__?.core?.invoke ?? globalThis.__TAURI__?.invoke;
  if (fn) return fn("open_full", { runId });
  return runId;
}
