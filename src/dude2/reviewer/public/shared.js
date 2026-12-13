/**
 * editor/type-check shim for the reviewer SPA.
 *
 * the browser imports `./shared.js`; the reviewer server resolves that URL to
 * `../shared.js` (the module shared verbatim with node), so there is no real
 * file here at runtime. this re-export exists only so tsserver/tsc can follow
 * the import without the reviewer needing a bundler.
 */
export * from "../shared.js";
