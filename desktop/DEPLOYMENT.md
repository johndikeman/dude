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
`workflow_dispatch`). it uploads `.deb` / `.AppImage` / `.rpm` if the package
produces them plus the raw `dude2-desktop` binary as an Actions artifact.

download:

1. open PR #169 (or the `dude2` branch) -> **Checks** -> *Build desktop binary*,
   or go to **Actions** -> *Build desktop binary* -> newest run.
2. scroll to **Artifacts**, download `dude2-desktop-<sha>.zip`.
3. unzip and either:

```bash
sudo dpkg -i dude2-desktop_*.deb      # if a .deb is present
./dude2-desktop                        # raw binary fallback
```

artifacts are retained for 30 days. no signing, no release upload yet; attach
to a release manually if you want a stable download link.
