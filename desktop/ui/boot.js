/** runs before app.js so module/import failures still get logged + shown. */
import { installErrorHandlers, log, startBootWatchdog } from "./log.js";

installErrorHandlers();
log.info(
  "boot",
  `page loaded url=${globalThis.location?.href ?? "?"} tauri=${Boolean(globalThis.__TAURI__)} config=${Boolean(globalThis.__DUDE2_CONFIG__)} quick=${globalThis.__DUDE2_QUICK__ === true}`,
);
startBootWatchdog();
