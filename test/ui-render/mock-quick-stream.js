// screenshot harness: mock the quick-stream bridge + tauri shell, then submit a
// prompt so we can visually verify the quick view and the streamed answer.
// use with `.pi/skills/ui-screenshot/shot.mjs --inject`.
//
//   node .pi/skills/ui-screenshot/shot.mjs ./desktop/ui/index.html \
//     --inject ./test/ui-render/mock-tauri.js \
//     --inject ./test/ui-render/mock-quick-stream.js \
//     --wait-ms 1800 --out /tmp/quick-send.png
(() => {
  const enc = new TextEncoder();
  const lines = [
    { type: "run", runId: "run-mock-1" },
    { type: "delta", text: "hey john — here's a streamed answer. " },
    { type: "delta", text: "quick view streams a real run, and " },
    { type: "delta", text: "the panel stays centered at the bottom.\n" },
    { type: "done", runId: "run-mock-1" },
  ];

  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/api/quick")) {
      const body = new ReadableStream({
        async start(controller) {
          for (const line of lines) {
            controller.enqueue(enc.encode(`${JSON.stringify(line)}\n`));
            await new Promise((r) => setTimeout(r, 120));
          }
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    }
    return new Response("{}", { status: 200 });
  };

  // after boot, open quick, type, and submit.
  setTimeout(() => {
    document.getElementById("quick-toggle")?.click();
    const input = document.getElementById("quick-input");
    if (input) input.value = "what's up";
    document.getElementById("quick-form")?.requestSubmit?.();
  }, 600);
})();
