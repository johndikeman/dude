/**
 * dude version stamping for pi session files.
 *
 * john (2026-12-01): "mark the session files with the hash of the dude version
 * that produced it? that way we can compare sessions from before/after
 * particular changes". a session header is written once by pi, so new sessions
 * carry `dudeVersion` in the header; resumed sessions append a `dude_version`
 * custom entry so a run after a code change is still attributable.
 *
 * the hash is resolved from (in order): env override -> nix-built metadata
 * file -> git HEAD of a dev checkout -> package version. the nix module bakes
 * .dude-version.json into the store path because git metadata never survives
 * a fetchFromGitHub/flake source copy.
 */

import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";

export const VERSION_METADATA_FILE = ".dude-version.json";

/** package root of this checkout / nix store path. */
export function packageRoot() {
  return fileURLToPath(new URL("../../", import.meta.url));
}

/**
 * @param {any} values
 */
function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * @param {any} value
 */
function cleanVersion(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * resolve the running dude revision. injectable fs/git for tests.
 * returns a full commit hash (optionally `+dirty`) or `v<package-version>`
 * when no revision metadata is available.
  * @param {any} opts
*/
export function resolveDudeVersionHash(opts = {}) {
  const {
    env = process.env,
    root = packageRoot(),
    readFileSync = fs.readFileSync,
    existsSync = fs.existsSync,
    execFileSyncFn = execFileSync,
  } = opts;

  const fromEnv = firstNonEmpty(env.DUDE2_VERSION_HASH, env.DUDE_VERSION_HASH);
  if (fromEnv) return fromEnv;

  const metadataPath = path.join(root, VERSION_METADATA_FILE);
  if (existsSync(metadataPath)) {
    try {
      const meta = JSON.parse(readFileSync(metadataPath, "utf8"));
      const fromMeta = firstNonEmpty(meta?.rev, meta?.hash, meta?.shortRev);
      if (fromMeta) return fromMeta;
    } catch {
      // malformed/unreadable metadata is non-fatal: try the next source
    }
  }

  try {
    const rev = String(
      execFileSyncFn("git", ["rev-parse", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ).trim();
    if (rev) {
      let dirty = false;
      try {
        dirty = String(
          execFileSyncFn("git", ["status", "--porcelain", "--untracked-files=no"], {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }),
        ).trim().length > 0;
      } catch {
        // git exists but status failed: keep the clean revision
      }
      return dirty ? `${rev}+dirty` : rev;
    }
  } catch {
    // not a git checkout (the normal nix store case)
  }

  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    const version = cleanVersion(pkg?.version);
    if (version) return `v${version}`;
  } catch {
    // no package.json: no version we can name
  }

  return null;
}

/**
 * stamp the current session with the running dude revision.
 *
 * mode "create": write the version into the header (persisted with pi's first
 * flush). mode "resume": append a custom entry, because mutating a header
 * that is already on disk would not be saved.
 *
 * returns the hash used (or null when it could not be resolved).
  * @param {any} sessionManager
 * @param {any} opts
*/
export function stampSessionVersion(sessionManager, opts = {}) {
  const { env = process.env, mode = "create", log = () => {}, ...resolveOpts } = opts;
  const hash = cleanVersion(opts.hash) ?? resolveDudeVersionHash({ env, ...resolveOpts });
  if (!hash) return null;

  try {
    if (mode === "create") {
      const header = sessionManager?.getHeader?.();
      if (header?.type === "session" && !header.dudeVersion) header.dudeVersion = hash;
    } else if (typeof sessionManager?.appendCustomEntry === "function") {
      sessionManager.appendCustomEntry("dude_version", {
        hash,
        runId: env.DUDE2_RUN_ID ?? null,
      });
    }
    return hash;
  } catch (e) {
    log(`dude version stamp failed (non-fatal): ${/** @type {any} */ (e)?.message || e}`);
    return null;
  }
}
