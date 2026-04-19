# nextauth-session-dedupe

## 0.2.0

### Minor Changes

- Add `clearSessionCache()` for explicit post-`signOut()` / `signIn()`
  invalidation.

  Without explicit invalidation, a `getSession()` call within `ttlMs`
  (default 1.5 s) after sign-out could be answered from the stale
  authenticated response. This is a UX consistency window, not a security
  issue — the server has already revoked the session — but apps that want
  zero such window can now call `clearSessionCache()` to wipe the cache
  immediately:

  ```ts
  import { signOut } from "next-auth/react";
  import { clearSessionCache } from "nextauth-session-dedupe";

  await signOut({ redirect: false });
  clearSessionCache();
  ```

  `clearSessionCache()` does not uninstall the wrapper. It is a safe no-op
  on the server and when the wrapper is not installed.

  Correctness notes:

  - `clearSessionCache()` is race-safe with in-flight requests. If a
    session fetch is already in flight when invalidation happens, its
    response is still delivered to any joined callers but is **not**
    written to the cache. The next read starts a fresh upstream request.
    This closes the window where a pre-signout response could have
    repopulated the cache milliseconds after invalidation.
  - New callers arriving after `clearSessionCache()` (but before the
    pre-invalidation request resolves) start a fresh upstream call
    instead of joining the stale one.

### Patch Changes

- Defensive fix: `buildResponseFromCache()` no longer throws when the
  cached entry has a null-body status (`204` / `205`). The session
  endpoint always returns JSON so this never fires for the primary use
  case, but it matters for users who route the dedupe at a different
  endpoint via the `match` option.

- Preserve `referrer` and `referrerPolicy` on the detached upstream
  request. Auth backends that rely on the referrer (CSRF heuristics,
  audit logging, referrer-gated endpoints) now see the same upstream
  call the caller would have issued directly.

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
