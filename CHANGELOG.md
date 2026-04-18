# nextauth-session-dedupe

## 0.1.0

### Minor Changes

- Initial release.

  Drop-in fix for NextAuth v5 / Auth.js firing duplicate `GET /api/auth/session`
  requests on every page load. Dedupes at the `window.fetch` layer with a short
  TTL cache and in-flight promise coalescing.

  Features:

  - Zero dependencies; ESM + CJS with full TypeScript types.
  - `installSessionFetchDedupe(options)` named entry point and
    `nextauth-session-dedupe/auto` side-effect entry point.
  - `AbortSignal` isolation: one caller aborting never kills the shared
    upstream request or affects other joined callers.
  - Cross-origin auth endpoint support via absolute-URL `path`, plus a
    custom `match` escape hatch.
  - Honors explicit cache bypass (`cache: "no-store" | "reload" | "no-cache"`
    and `Cache-Control: no-cache/no-store` request headers).
  - SSR-safe: no-op on the server; never touches `globalThis.fetch` in Node.
  - Idempotent install; returns an `uninstall()` function.
