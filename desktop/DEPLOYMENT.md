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
  url = "https://vps-cd94971d.taild3c4d8.ts.net";
  bridgeUrl = "https://vps-cd94971d.taild3c4d8.ts.net/desk";
  quickKey = "SUPER + D";
  qtPicsDir = ""; # empty disables the layer
};
```

the module writes `~/.config/hypr/dude2.lua`; add one line to `nix/main.lua`:

```lua
require("dude2")
```
