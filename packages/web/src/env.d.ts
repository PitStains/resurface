// Injected by Vite's `define` (see vite.config.ts). True only in the read-only
// static mirror build (VITE_TARGET=static); false in the normal server build.
declare const __STATIC_MODE__: boolean;

// Vite asset-URL imports (e.g. the sql.js-httpvfs worker and wasm): resolve to
// the emitted asset's URL string at build time.
declare module "*?url" {
  const url: string;
  export default url;
}
