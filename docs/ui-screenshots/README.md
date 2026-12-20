# screenshot proof

generated with `.pi/skills/ui-screenshot/shot.mjs`. the first four use the
mock tauri shell injected before page boot; the last two are the **real**
`nix build .#dude2-desktop` binary running headless under Xvfb (see
`docs/egl-headless.md`).

| file | what it shows |
|---|---|
| `01-carousel-blank.png` | before data loads: intentional empty shell, no cards |
| `02-carousel-loaded.png` | after `list_sessions`: newest card centred, older cards above |
| `03-quick-open-centered.png` | quick panel centred at the bottom (not bottom-right) |
| `04-quick-send-streamed.png` | quick submit streams a mocked run into the panel |
| `05-native-tauri-carousel.png` | real tauri window, reviewer online, live sessions |
| `06-native-tauri-quick.png` | real `--quick` window, input centred |

regenerate the mock shots:

```bash
node test/ui-render/snap-inject.mjs > /tmp/inject.js   # live reviewer data
SHOT=.pi/skills/ui-screenshot/shot.mjs

node $SHOT desktop/ui/index.html --inject /tmp/inject.js \
  --wait-selector .session-card --out /tmp/loaded.png
node $SHOT desktop/ui/index.html --inject /tmp/inject.js \
  --js 'setTimeout(()=>document.getElementById("quick-toggle").click(),400)' \
  --wait-ms 1200 --out /tmp/quick.png
node $SHOT desktop/ui/index.html --inject /tmp/inject.js \
  --inject ./test/ui-render/mock-quick-stream.js \
  --wait-ms 2000 --out /tmp/quick-send.png
```
