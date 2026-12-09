import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { snapshotWatchHashes, syncAttributedChanges, watchFilesFromEnv } from "./watch-state-sync.js";

/**
 * dude2-watch-state-sync — pi extension that keeps
 * `~/.config/dude2/watch-state.json` current across the agent's own writes to
 * the vault indexes (dude2-tasks.md, ai-projects-dude2.md).
 *
 * the dispatcher's file watcher fires ~7 quiet minutes after a checklist
 * change, so an agent edit would wake the agent again (a self-trigger
 * cascade). the old fix re-baselined the whole index after every clean run,
 * which also swallowed edits a *human* made while that run was executing.
 *
 * instead, snapshot the indexes at tool_execution_start and re-baseline only
 * the ones that changed by tool_execution_end: any filesystem change the agent
 * makes through a tool call (edit, write, bash, python, anything) is
 * attributed to that call, and changes that land between calls stay pending so
 * they fire normally.
 *
 * self-contained by design — see the comment in watch-state-sync.js.
 */
export default function (pi: ExtensionAPI) {
  const { stateFile, files } = watchFilesFromEnv();
  if (!stateFile) return;

  // toolCallId -> {key: hash} snapshot; tool calls run in parallel
  const snapshots = new Map<string, Record<string, string>>();

  pi.on("tool_execution_start", async (event: any) => {
    try {
      const id = event?.toolCallId;
      if (!id) return;
      snapshots.set(id, snapshotWatchHashes({ files }));
    } catch (err: any) {
      console.error(`[watch-state-sync] snapshot failed: ${err?.message ?? err}`);
    }
  });

  pi.on("tool_execution_end", async (event: any) => {
    try {
      const id = event?.toolCallId;
      const before = id ? snapshots.get(id) : undefined;
      if (id) snapshots.delete(id);
      if (!before) return;
      const synced = syncAttributedChanges({ stateFile, files, before });
      if (synced.length) {
        console.error(`[watch-state-sync] re-baselined ${synced.join(", ")} after ${event?.toolName ?? "tool"}`);
      }
    } catch (err: any) {
      console.error(`[watch-state-sync] sync failed: ${err?.message ?? err}`);
    }
  });
}
