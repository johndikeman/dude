# deployment wiring (dotfiles PRs)

app + bridge land in the dude repo. the two dotfiles branches get the
transport and desktop registration.

## vps_nix (branch `vps_nix`)

enable the bridge service (defaults to `127.0.0.1:4725`) and add the Caddy
route. keep the reviewer catch-all; `/desk/*` strips the prefix:

```caddyfile
handle_path /desk/* {
  reverse_proxy 127.0.0.1:4725
}
```

also set `services.dude2-agent.desktopBridge.enable = true;` and optionally
share `desktopBridge.tokenFile` with `reviewer.tokenFile`. never funnel.

## nixos-desktop (branch `nixos-desktop`)

import the module and configure the quick key/keymap/qt pictures:

```nix
programs.dude2Desktop = {
  enable = true;
  url = "https://vps.bream-hexatonic.ts.net";
  bridgeUrl = "https://vps.bream-hexatonic.ts.net/desk";
  quickKey = "SUPER + D";
  qtPicsDir = ""; # empty disables the layer
};
```

the module writes `~/.config/hypr/dude2.lua`; add one line to `nix/main.lua`:

```lua
require("dude2")
```

## prebuilt desktop binary (no local rust)

john doesn't build rust locally. `.github/workflows/desktop-build.yml` runs
`nix build .#dude2-desktop` on `ubuntu-latest` for pushes touching `desktop/**`,
`nix/dude2-desktop.nix`, `flake.nix`, or the workflow itself (also
`workflow_dispatch`). it then runs `nix bundle` (arx) and uploads
`dude2-desktop-arx`, a single self-contained executable that runs outside the
nix store, plus any `.deb` / `.AppImage` / `.rpm` the package produces.

the plain `result/bin/dude2-desktop` is a 16KB wrapper that execs an absolute
`/nix/store/...` path, so it is *not* uploaded by itself; always use the
`dude2-desktop-arx` artifact or install via nix.

download:

1. open PR #169 (or the `dude2` branch) -> **Checks** -> *Build desktop binary*,
   or go to **Actions** -> *Build desktop binary* -> newest successful run.
2. scroll to **Artifacts**, download `dude2-desktop-<sha>.zip` (30-day
   retention), or grab the same file from **Releases** (tag `desktop-<hash>`,
   permanent).
3. unzip, then:

```bash
chmod +x dude2-desktop-arx
./dude2-desktop-arx --quick     # or without --quick for the full carousel
```

first launch extracts the runtime closure, so it is slower; later launches are
normal.

## prebuilt binary through nix (no rust, no manual download)

the same arx asset is wired into the flake, so a nixos/home-manager rebuild can
pull it instead of compiling the app. two ways:

```nix
# direct
programs.dude2Desktop.package =
  inputs.dude.packages.${system}.dude2-desktop-bin;

# or the convenience switch
programs.dude2Desktop.usePrebuilt = true;
```

`dude2-desktop-bin` fetches the release asset recorded in
`desktop/prebuilt.json` (hash + release tag). the workflow writes that file
right after publishing the release and commits it back to the branch, so a
`nix flake update dude` picks up a new binary. if the file is absent (CI hasn't
run since the feature landed) the package fails with a clear message and the
source build `.#dude2-desktop` still works.

caveats:

- the arx bundle is ~450MB and extracts to `~/.cache` on first launch.
- it needs unprivileged namespaces/bubblewrap at runtime; normal NixOS desktop
  hosts have that. containers often don't (bind-mount permission errors).
- pin the flake input to a revision that contains `desktop/prebuilt.json`.
  the revision baked into the binary is `prebuilt.json`'s `rev`.
