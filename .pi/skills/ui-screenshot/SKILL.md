---
name: ui-screenshot
description: "Render a web UI or local HTML file in headless Chromium and save a PNG the model can actually SEE via the read tool. Use to visually verify that an interface looks correct (layout, centering, empty state, missing data) and to capture proof screenshots for reviews. Zero npm deps; drives Chromium over CDP with node's built-in WebSocket. Also covers screenshots of native/tauri windows under Xvfb."
---

# UI Screenshot

An LLM can't see a running interface. This skill renders it for real, writes a
PNG, then you `read` that PNG — the harness attaches it as an image so you can
visually confirm layout, centering, spacing, empty-vs-loaded state, and whether
anything is even on screen.

Works for: live urls, local html/js apps (ES modules included), and native
X11/GTK/WebKit windows via Xvfb.

## quick start

```bash
SHOT=.pi/skills/ui-screenshot/shot.mjs

# a live page
node $SHOT https://example.com --out /tmp/example.png --window 1280x800
# read it — this is the step that lets you SEE the result
# (use the read tool on /tmp/example.png)

# a local web app (served over http so ES module imports work)
node $SHOT ./desktop/ui/index.html --out /tmp/ui.png --window 1100x820

# inject config / mocks before any page script runs, wait for a selector
node $SHOT ./desktop/ui/index.html \
  --inject ./test/ui-render/mock-tauri.js \
  --wait-selector ".session-card" --wait-ms 400 \
  --out /tmp/ui-loaded.png
```

Always `read` the output png — that's the whole point.

## flags

| flag | meaning |
|---|---|
| `--out <path>` | png output (default `./screenshot.png`) |
| `--window <WxH>` | viewport, default `1280x800` |
| `--scale <n>` | device scale factor (`2` = crisp/retina) |
| `--full-page` | capture whole scrollable page |
| `--wait-ms <n>` | settle time after load (default 400) |
| `--wait-selector <sel>` | wait until selector exists before capture |
| `--inject <file.js>` | run JS before page scripts (repeatable) |
| `--js <inline>` | inline injection (repeatable) |
| `--eval <expr>` | evaluate after load, print result to stderr (debug) |
| `--dark` | force `prefers-color-scheme: dark` |
| `--verbose` | dump chromium stderr |

The browser binary is auto-detected (`SHOT_BROWSER_BIN`, then PATH, then the
nix store). Set `SHOT_BROWSER_BIN` if you need a specific one.

Console output and uncaught exceptions are printed to stderr automatically, so
a blank screenshot tells you *why* it's blank (missing config, thrown import,
network error).

## why it serves local files over http

`file://` blocks ES module imports and most `fetch`, which makes real apps
render blank. `shot.mjs` starts a throwaway static server rooted at the file's
directory, so `import "./api.js"` and `fetch(...)` behave like production. It
also means `Page.addScriptToEvaluateOnNewDocument` injection reliably lands
before the app boots.

## verifying a tauri / webview app without a display

The tauri UI is plain html/js that expects `window.__TAURI__.core.invoke` and an
injected `window.__DUDE2_CONFIG__`. You don't need the binary to check layout:
serve `ui/`, inject a mock backend, screenshot.

`test/ui-render/mock-tauri.js` (in this repo) is a ready mock: it stubs
`__TAURI__.core.invoke` (`health`, `list_sessions`, `session_detail`, ...) and
sets a config, driven by a `window.__SHOT_DATA__` sessions list. Generate it
from the live reviewer so the screenshot uses real session rows:

```bash
node test/ui-render/snap-inject.mjs > /tmp/inject.js   # pulls /api/sessions
node $SHOT desktop/ui/index.html --inject /tmp/inject.js \
  --wait-selector ".session-card" --out /tmp/ui.png
```

Then `read /tmp/ui.png` and judge: are sessions visible? is the quick panel
centered at the bottom? does the empty state look intentional?

## native window screenshots (tauri/x11) under a headless host

WebKitGTK refuses to init EGL on a GPU-less host with the classic
`EGL_BAD_PARAMETER`. Two ways forward:

1. **prefer the html path above** — it verifies the UI without a GPU.
2. if you must capture the *real* window, run under Xvfb with a mesa **from the
   app's own pinned nixpkgs** (not `nixpkgs#mesa`/unstable). a newer mesa is
   built against a newer glibc and libglvnd silently fails to load it, so
   surfaceless EGL is skipped and the default display aborts.

```bash
# mesa matching the app closure (first run builds/fetches it)
REV=$(nix flake metadata --json | python3 -c 'import sys,json;print(json.load(sys.stdin)["locks"]["nodes"]["nixpkgs"]["locked"]["rev"])')
nix build "github:nixos/nixpkgs/$REV#mesa" -o /tmp/mesa-pinned

XVFB=$(ls /nix/store/*-xvfb-*/bin/Xvfb | head -1)
$XVFB :99 -screen 0 1280x800x24 &
export DISPLAY=:99
MESA=/tmp/mesa-pinned
export __EGL_VENDOR_LIBRARY_FILENAMES=$MESA/share/glvnd/egl_vendor.d/50_mesa.json
export LIBGL_DRIVERS_PATH=$MESA/lib/dri
export LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe EGL_PLATFORM=x11
export WEBKIT_DISABLE_COMPOSITING_MODE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1
export GDK_BACKEND=x11
export XDG_CONFIG_HOME=/tmp/xdg   # config.json pointing at 127.0.0.1 services
./result/bin/dude2-desktop &   # or --quick
sleep 6
IMPORT=$(ls /nix/store/*-imagemagick-*/bin/import | head -1)
$IMPORT -window root /tmp/native.png
```

The full diagnosis and why the unstable mesa fails is in
`docs/egl-headless.md`. verified working: `docs/ui-screenshots/05-native-tauri-carousel.png`
and `06-native-tauri-quick.png`.

## troubleshooting

- all black / top bar only: an uncaught error or missing config. stderr prints
  `[uncaught]`; add `--eval 'document.body.innerHTML.length'`.
- sessions missing: the mock `list_sessions` returned `[]`, or `--wait-selector`
  fired before async data. raise `--wait-ms`.
- fonts look wrong: the font file is missing under `ui/fonts/`; the static
  server serves it if present.
- "no chromium found": set `SHOT_BROWSER_BIN=/nix/store/.../bin/chromium`.
