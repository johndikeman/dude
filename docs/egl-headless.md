# headless tauri screenshots (webkitgtk + xvfb)

the desktop app is webkitgtk 2.52. on a GPU-less host the web process aborts
with:

```
Could not create default EGL display: EGL_BAD_PARAMETER. Aborting...
```

## root cause

`WebProcess::initializePlatformDisplayIfNeeded()` tries, in order:

1. `PlatformDisplayGBM` (needs `/dev/dri`, absent here)
2. `PlatformDisplaySurfaceless` (only if `eglQueryString(null, EGL_EXTENSIONS)`
   advertises `EGL_MESA_platform_surfaceless`)
3. `PlatformDisplayDefault` -> `eglGetDisplay(EGL_DEFAULT_DISPLAY)`

on this host the app's `libglvnd` loads a mesa EGL vendor from a **different
nixpkgs**. if that mesa was built against a newer glibc than the app (e.g.
unstable mesa/glibc 2.44 in an app built with glibc 2.42), `dlopen` of
`libEGL_mesa.so.0` fails, so `eglQueryString` returns an empty client-extension
string. surfaceless is skipped and the default X11 EGL display then fails.

in short: **use a mesa + libglvnd from the same nixpkgs/glibc as the app.**
pointing at `nixpkgs#mesa` (unstable) is not enough even though `eglinfo` works
from that shell.

## working recipe

```bash
# 1. mesa from the app's pinned nixpkgs (NOT the registry)
REV=$(cd repo && nix flake metadata --json \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["locks"]["nodes"]["nixpkgs"]["locked"]["rev"])')
nix build "github:nixos/nixpkgs/$REV#mesa" -o /tmp/mesa-pinned

# 2. xvfb (any nixpkgs) and imagemagick for capture
XVFB=$(ls /nix/store/*-xvfb-*/bin/Xvfb | head -1)
$XVFB :99 -screen 0 1280x800x24 &
export DISPLAY=:99

# 3. software EGL from the pinned mesa
MESA=/tmp/mesa-pinned
export __EGL_VENDOR_LIBRARY_FILENAMES=$MESA/share/glvnd/egl_vendor.d/50_mesa.json
export LIBGL_DRIVERS_PATH=$MESA/lib/dri
export LIBGL_ALWAYS_SOFTWARE=1
export GALLIUM_DRIVER=llvmpipe
export EGL_PLATFORM=x11
export WEBKIT_DISABLE_COMPOSITING_MODE=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export GDK_BACKEND=x11

# 4. run the real binary against a config that points at local services
export XDG_CONFIG_HOME=/tmp/xdg   # contains dude2-desktop/config.json
./result-desktop/bin/dude2-desktop &   # or --quick
sleep 6

# 5. capture the root window
IMPORT=$(ls /nix/store/*-imagemagick-*/bin/import | head -1)
$IMPORT -window root /tmp/native.png
```

then `read` `/tmp/native.png`.

## why not just this every time

step 1 needs one extra mesa build (cached by nix after the first time). for
layout/empty-state/centering checks the mock-html path in `SKILL.md` is faster
and needs no GL at all. use the native path for proof that the packaged binary
really serves the UI and talks to the reviewer.

## what was verified

- `nix build .#dude2-desktop` exits 0 on the pinned nixpkgs.
- the real binary under the recipe above shows the carousel with live reviewer
  sessions, `online` in the header, and a centred quick panel for `--quick`.
- see `docs/ui-screenshots/05-native-tauri-carousel.png` and
  `06-native-tauri-quick.png`.
