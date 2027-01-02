---
name: tailscale
description: "our tailnet setup (vps, john's nixos box, gl-mt6000 exit route) and how to use the home exit node when the vps ip gets blocked."
---

# tailscale

## what our setup looks like

- tailnet: `jrobdikeman@gmail.com`, magicdns suffix `bream-hexatonic.ts.net`.
- `vps` (`100.93.79.19`): the ubuntu box dude runs on. tailscale is apt-installed (imperative, not nix), hostname `vps`. this is the normal egress for everything dude does.
- `nixos` (`100.96.6.124`): john's nixos host. `ssh john@nixos` or `tailscale ssh nixos` gets you there (first tailscale ssh may ask for a browser auth check). `john@nixos` is the shorthand.
- `gl-mt6000` (`100.104.213.34`): john's home router, always online, advertises an exit node. in this skill i call that the `gtl` exit route.
- services are tailnet-only, no funnel: `tailscale serve` terminates tls and proxies to the caddy gateway. `https://vps.bream-hexatonic.ts.net/` is the dude2 reviewer, `:8443` is home assistant.

## quick checks

```bash
tailscale status
tailscale ip
tailscale exit-node list
tailscale serve status
tailscale get exit-node
```

## if something blocks the vps ip

symptoms: `403` / `429`, cloudflare challenge loops, "unusual traffic" pages, geo mismatch, an api that works from a laptop but not from the vps. datacenter ips get blocked a lot; the fix is to borrow the home residential ip for a bit.

1. check where you currently come out:

   ```bash
   curl -s https://ipinfo.io/json
   ```

   on the normal route this is the ovh box (strasbourg).

2. make sure the exit node is visible:

   ```bash
   tailscale exit-node list
   ```

   you should see `gl-mt6000` advertising an exit node.

3. flip egress through the `gtl` route:

   ```bash
   tailscale set --exit-node=gl-mt6000
   ```

   `tailscale` runs as operator `ubuntu` here, so no sudo needed normally. add sudo only if it complains about the socket.

4. verify it took:

   ```bash
   tailscale status
   curl -s https://ifconfig.me
   ```

   status should mention `exit node: gl-mt6000`, and the ip should be john's residential ip instead of ovh.

5. retry whatever was blocked.

6. **always turn it back off when done**:

   ```bash
   tailscale set --exit-node=""
   ```

## gotchas

- an exit node routes *all* vps internet traffic, not just the one host or api you're fighting. other concurrent runs/requests will go through john's home upload too, which can be slower.
- it breaks if john's home internet is down. if things suddenly time out after flipping, check `tailscale status` / `tailscale ping gl-mt6000` and fall back by unsetting the exit node.
- the exit-node preference is stored in tailscaled state, so it survives a reboot. that also means it is not declarative and easy to forget. unset it when you're done, don't leave the vps permanently on the home route.
- don't run `tailscale up` on the vps just to change this; use `tailscale set` so existing flags (ssh, routes, etc.) stay put.
- `tailscale serve status` may still list the old `vps-cd94971d.taild3c4d8.ts.net` names. magicdns now uses `bream-hexatonic.ts.net`; use the new suffix.
- if you need the vps's local lan reachable while the exit node is on, there is `--exit-node-allow-lan-access`, but that is rarely what you want here.
