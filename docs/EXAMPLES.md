# Examples

These examples demonstrate using `fetch-coalescer` for duplicate GET requests in
any app. The default configuration targets the Auth.js / NextAuth session
endpoint, but you can point it at any URL(s).

## Quick expectations (what you should see)

### Network tab

- **Coalescing:** multiple overlapping callers → **one** actual network request.
- **TTL replay:** a repeat call within `ttlMs` → **zero** network requests.
- **Bypass:** a call with `cache: "no-store"` or `Cache-Control: no-cache` → always hits network.

### `getCoalescerStats()` (example shapes)

Numbers depend on your app, but these are the typical patterns:

- After **two concurrent** callers to the same URL:

  - `misses` increases by **1**
  - `coalesced` increases by **1**

- After a **repeat** call within `ttlMs`:

  - `hits` increases by **1**

- After calling `clearCoalescerCache()`:

  - `cacheClears` increases by **1**

## 1) Coalesce duplicate GETs for a couple of endpoints

```ts
import { installFetchCoalescer } from "fetch-coalescer";

installFetchCoalescer({
	paths: ["/api/me", "/api/feature-flags"],
	ttlMs: 300,
});
```

**Expected**

- Open DevTools → Network and trigger two components to load `/api/me` at once.
  You should see **one** request during the overlap window.

## 2) Coalesce a cross-origin endpoint

```ts
import { installFetchCoalescer } from "fetch-coalescer";

installFetchCoalescer({
	path: "https://auth.example.com/api/auth/session",
});
```

**Expected**

- Two overlapping `fetch("https://auth.example.com/api/auth/session")` calls should result in **one** upstream request.

## 3) Custom matcher

Use this when you need stricter matching than pathname `endsWith`, or you want
to dedupe a family of routes.

```ts
import { installFetchCoalescer } from "fetch-coalescer";

installFetchCoalescer({
	match: ({ url, sameOrigin }) =>
		sameOrigin && url.pathname.startsWith("/api/") && url.searchParams.has("dedupe"),
});
```

**Expected**

- `fetch("/api/users?dedupe=1")` coalesces, while `fetch("/api/users")` passes through untouched.

## 4) Bypass dedupe for a fresh read

```ts
await fetch("/api/me", { cache: "no-store" });
// or:
await fetch("/api/me", { headers: { "cache-control": "no-cache" } });
```

**Expected**

- Even if the response is cached or in-flight, this call should still hit the network.

## 5) Explicit invalidation + stats

```ts
import { clearCoalescerCache, getCoalescerStats } from "fetch-coalescer";

console.log(getCoalescerStats());
clearCoalescerCache();
```

**Expected**

- `cacheClears` increments by 1 after calling `clearCoalescerCache()`.

## 6) Minimal coalescing demo (copy/paste)

```ts
import {
	clearCoalescerCache,
	getCoalescerStats,
	installFetchCoalescer,
} from "fetch-coalescer";

installFetchCoalescer({ path: "/api/me", ttlMs: 500 });
clearCoalescerCache();

const a = fetch("/api/me");
const b = fetch("/api/me");
await Promise.all([a, b]);

console.log(getCoalescerStats());
```

**Expected**

- Network: **one** `/api/me` request
- Stats: roughly `{ misses: 1, coalesced: 1, hits: 0, cacheClears: 1 }`

## 7) TTL replay demo (cache hit)

```ts
import { getCoalescerStats, installFetchCoalescer } from "fetch-coalescer";

installFetchCoalescer({ path: "/api/me", ttlMs: 1500 });

await fetch("/api/me"); // miss
await fetch("/api/me"); // hit (if within 1.5s)

console.log(getCoalescerStats());
```

**Expected**

- Stats: `hits` increases by 1 on the second call.

## 6) Notes / constraints

- **GET only:** non-GET requests always pass through.
- **In-memory:** cache is not persisted across page reloads.
- **Small bodies:** intended for small JSON responses. If you use `match` for
  other endpoints, keep the response size in mind.

