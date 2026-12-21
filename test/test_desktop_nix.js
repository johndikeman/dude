import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (p) => fs.readFileSync(p, "utf8");

test("flake exposes desktop packages and module", () => {
  const flake = read("flake.nix");
  for (const name of ["cartograph-font", "dude2-desktop-ui", "dude2-desktop", "dude2-android"]) {
    assert.match(flake, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(flake, /homeManagerModules/);
  assert.match(flake, /dude2-desktop\s*=/);
});

test("desktop module declares the nix contract and generated config", () => {
  const nix = read("nix/dude2-desktop.nix");
  for (const opt of ["enable", "package", "url", "bridgeUrl", "quickKey", "keymap", "theme", "qtPicsDir", "font", "autostart", "android"]) {
    assert.match(nix, new RegExp(`\\b${opt}\\b`), `missing option ${opt}`);
  }
  assert.match(nix, /config\.json/);
  assert.match(nix, /dude2\.lua/);
  assert.match(nix, /\.desktop/);
});

test("bridge service/options are declared in the agent module", () => {
  const nix = read("nix/dude-agent.nix");
  for (const opt of ["desktopBridge", "enable", "port", "tokenFile", "titleModel"]) {
    assert.match(nix, new RegExp(opt));
  }
  assert.match(nix, /dude2-desktop-bridge/);
  assert.match(nix, /DUDE2_DESKTOP_BRIDGE_PORT/);
});

test("android project/lock and install docs are committed", () => {
  assert.ok(fs.existsSync("desktop/src-tauri/gen/android"));
  assert.ok(fs.existsSync("desktop/gradle2nix.lock"));
  const readme = read("desktop/README.md");
  assert.match(readme, /adb install/);
  assert.match(readme, /unsigned apk/i);
  assert.match(readme, /sideload/i);
});

test("prebuilt desktop manifest matches its release tag (when present)", () => {
  // desktop/prebuilt.json is written by CI after the first successful build;
  // before that the source build is the only path, so skip instead of failing.
  if (!fs.existsSync("desktop/prebuilt.json")) return;
  const manifest = JSON.parse(read("desktop/prebuilt.json"));
  assert.match(manifest.rev, /^[0-9a-f]{40}$/, "rev must be a full commit sha");
  assert.match(manifest.hash, /^sha256-[A-Za-z0-9+/=]+$/, "hash must be an sri sha256");
  const hex = Buffer.from(manifest.hash.slice("sha256-".length), "base64").toString("hex");
  assert.equal(hex.length, 64, "sri hash must decode to 32 bytes");
  // the release tag is the first 12 hex chars of the asset content hash, so
  // json and asset can never drift apart. `hash` is flat content; `narHash`
  // is the NAR hash fetchurl checks once it chmods the download executable.
  assert.equal(manifest.tag, `desktop-${hex.slice(0, 12)}`);
  if (manifest.narHash) {
    assert.match(manifest.narHash, /^sha256-[A-Za-z0-9+/=]+$/, "narHash must be an sri sha256");
    const narHex = Buffer.from(manifest.narHash.slice("sha256-".length), "base64").toString("hex");
    assert.equal(narHex.length, 64, "nar hash must decode to 32 bytes");
  }
});

test("prebuilt binary is fetched executable so buildEnv links it", () => {
  // fetchurl defaults to 0444; buildEnv only links executable files from bin/,
  // so a read-only bundle silently vanishes from the profile (and PATH).
  const nix = read("desktop/nix/prebuilt.nix");
  // new manifests carry narHash; `executable` must follow it, otherwise
  // fetchurl validates a flat hash but produces a NAR-hashed executable.
  assert.match(nix, /hasNar\s*=\s*prebuilt\s*!=\s*null\s*&&\s*prebuilt\s*\?\s*narHash/);
  assert.match(nix, /hash\s*=\s*if\s+hasNar\s+then\s+prebuilt\.narHash\s+else\s+prebuilt\.hash/);
  assert.match(nix, /executable\s*=\s*hasNar/);
  assert.match(nix, /\$out\/bin\/dude2-desktop/);
});

test("flake and module expose the prebuilt desktop binary", () => {
  const flake = read("flake.nix");
  assert.match(flake, /dude2-desktop-bin/);
  assert.match(flake, /desktop\/nix\/prebuilt\.nix/);
  assert.match(flake, /desktop\/prebuilt\.json/);
  const nix = read("nix/dude2-desktop.nix");
  assert.match(nix, /usePrebuilt/);
  assert.match(nix, /dude2-desktop-bin/);
  const workflow = read(".github/workflows/desktop-build.yml");
  assert.match(workflow, /gh release create/);
  assert.match(workflow, /desktop\/prebuilt\.json/);
});

test("prebuilt bundle carries its own EGL/fontconfig (nix-user-chroot hides host /nix)", () => {
  // the arx extracts a private /nix and bind-mounts it over the host store.
  // host paths (NixOS /etc/fonts -> /nix/store, /run/opengl-driver -> /nix/store)
  // then dangle, so webkit aborts with `EGL_BAD_PARAMETER` and GTK cannot find
  // fontconfig. the bundled variant must ship mesa + fontconfig and point the
  // wrapper at those copies.
  const flake = read("flake.nix");
  assert.match(flake, /dude2-desktop-bundled\s*=/);
  assert.match(flake, /selfContainedGraphics\s*=\s*true/);

  const pkg = read("desktop/nix/package.nix");
  assert.match(pkg, /selfContainedGraphics\s*\?\s*false/);
  assert.match(pkg, /__EGL_VENDOR_LIBRARY_FILENAMES/);
  assert.match(pkg, /LIBGL_DRIVERS_PATH/);
  // libgbm hardcodes /run/opengl-driver/lib/gbm as its backend dir, so the
  // bundle must override GBM_BACKENDS_PATH or gbm_create_device() fails.
  assert.match(pkg, /GBM_BACKENDS_PATH/);
  assert.match(pkg, /\$\{mesa\}\/lib\/gbm/);
  assert.match(pkg, /FONTCONFIG_FILE/);
  assert.match(pkg, /\$\{mesa\}\/share\/glvnd\/egl_vendor\.d/);
  assert.match(pkg, /\$\{fontconfig\.out\}\/etc\/fonts\/fonts\.conf/);

  const workflow = read(".github/workflows/desktop-build.yml");
  assert.match(workflow, /nix bundle \.#dude2-desktop-bundled/);
});
