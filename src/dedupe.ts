/**
 * Client-side `window.fetch` wrapper: in-flight coalescing + short TTL cache for
 * duplicate GETs to a matched URL. Defaults suit Auth.js / NextAuth session;
 * configurable for any fetch-based duplicate-request pattern.
 *
 * ## The problem
 *
 * NextAuth v5 fires two `GET /api/auth/session` requests on every initial page
 * load:
 *
 *   1. `SessionProvider` mounts and calls its internal `_getSession()`, which
 *      issues the first fetch.
 *   2. When that fetch resolves, `getSession()` posts a message on a fresh
 *      `BroadcastChannel("next-auth")`. The channel that `SessionProvider`
 *      listens on is a separate instance, so the message delivers into the
 *      SAME tab and triggers a redundant second fetch a few milliseconds
 *      later.
 *
 * ## What this does
 *
 * Rather than patch NextAuth internals (`__NEXTAUTH._getSession`), this
 * library dedupes at the stable `window.fetch` layer:
 *
 *   - Any concurrent in-flight request for the session path coalesces onto a
 *     single network call. Each caller gets their own `.clone()` of the
 *     response so they can read the body independently.
 *   - After a successful response, the body is buffered in memory for a
 *     short TTL (default: 1.5 s), keyed by request URL. Any subsequent
 *     request to the same URL within the TTL is answered from that buffer
 *     with zero network cost.
 *
 * ## Edge cases handled
 *
 *   - **AbortSignal isolation.** One caller aborting never cancels the shared
 *     upstream network request or affects other joined callers. Each caller's
 *     returned promise respects only its own signal.
 *   - **Cross-origin endpoints.** Pass an absolute URL in `path` (e.g.
 *     `"https://auth.example.com/api/auth/session"`) to dedupe a session
 *     endpoint on a different origin.
 *   - **Custom routing.** Pass a `match` function for anything the default
 *     `endsWith` matcher can't express.
 *   - **Explicit cache bypass.** A request with `cache: "no-store"`,
 *     `"reload"`, or `"no-cache"` (or a `Cache-Control: no-cache/no-store`
 *     header) skips the dedupe entirely and hits the network.
 *   - **Already-aborted signal.** Rejects immediately, matching native
 *     `fetch` behavior.
 *   - **SSR / Node.** Every entry point is guarded by `typeof window !==
 *     "undefined"`; `globalThis.fetch` on the server is never touched.
 *   - **Explicit invalidation.** `clearCoalescerCache()` wipes the in-memory
 *     cache (e.g. right after `signOut()` / `signIn()`) so the next read
 *     hits the network and reflects the new auth state immediately.
 *
 * ## Why this is safe
 *
 *   - `fetch` is a web-standard API. Upgrades to NextAuth cannot rename or
 *     remove it.
 *   - Narrowly scoped: only requests that pass the matcher are affected.
 *     Everything else passes through untouched.
 *   - The TTL window is short enough that user-driven flows (sign in, sign
 *     out, manual `update()`) happen well outside it.
 *   - Idempotent: calling `installFetchCoalescer()` more than once is a
 *     no-op that only updates options on the existing wrapper.
 */

export interface CoalescerMatchContext {
	/** The fully-qualified URL of the request. */
	url: URL;
	/** Uppercased HTTP method. */
	method: string;
	/** `true` if `url.origin` matches `window.location.origin`. */
	sameOrigin: boolean;
}

export interface FetchCoalescerOptions {
	/**
	 * URL to dedupe on. Two forms are supported:
	 *
	 *   - **Pathname** (default): matched against the request's pathname with
	 *     `String.prototype.endsWith`. Same-origin only. Apps mounted under a
	 *     `basePath` (e.g. `/my-app/api/auth/session`) match automatically.
	 *   - **Absolute URL** (starts with `http://` or `https://`): matches
	 *     requests whose origin equals the URL's origin and whose pathname
	 *     ends with the URL's pathname. Use this when your auth endpoint
	 *     lives on a different origin than the page.
	 *
	 * Ignored when a custom `match` function is supplied, or when
	 * {@link paths} is non-empty.
	 *
	 * @default "/api/auth/session"
	 */
	path?: string;

	/**
	 * Multiple pathname or absolute URL patterns to dedupe. When non-empty,
	 * this takes precedence over {@link path}. Each entry uses the same
	 * rules as {@link path} (pathname `endsWith` for same-origin paths, or
	 * origin + pathname for absolute URLs).
	 *
	 * Cached responses and in-flight coalescing are keyed per resolved
	 * request URL (`origin` + `pathname` + `search`), so two different
	 * endpoints do not share one buffer.
	 */
	paths?: string[];

	/**
	 * Custom matcher. When provided, fully replaces the default matching
	 * logic. Return `true` to dedupe the request, `false` to pass through.
	 *
	 * Non-GET requests are always passed through, even if `match` returns
	 * `true`. Caching a non-idempotent method would be unsafe.
	 */
	match?: (context: CoalescerMatchContext) => boolean;

	/**
	 * Cache time-to-live in milliseconds. A second request that arrives within
	 * this window after a successful response is answered from cache.
	 *
	 * Keep this short. Too long and you risk masking real session changes;
	 * 1.5 s is enough to absorb the BroadcastChannel echo and any Strict Mode
	 * double-mount without being noticeable to users.
	 *
	 * @default 1500
	 */
	ttlMs?: number;

	/**
	 * When `true`, a `console.debug` message is logged every time a request is
	 * served from cache, joined onto an in-flight promise, or bypassed
	 * because the caller requested fresh data.
	 *
	 * @default false
	 */
	debug?: boolean;
}

/** Counters for observability; see {@link getCoalescerStats}. */
export interface CoalescerStats {
	/** Responses served from the in-memory TTL cache. */
	hits: number;
	/** New upstream fetches started (cache empty / expired, no in-flight join). */
	misses: number;
	/** Callers that joined an existing in-flight request instead of starting upstream. */
	coalesced: number;
	/** Times {@link clearCoalescerCache} ran while the wrapper was installed. */
	cacheClears: number;
}

interface CachedResponse {
	at: number;
	body: string;
	status: number;
	statusText: string;
	headers: Record<string, string>;
}

interface InstallState {
	paths: string[];
	match: ((context: CoalescerMatchContext) => boolean) | null;
	ttlMs: number;
	debug: boolean;
	/** Per-request URL key → buffered response (see {@link buildCacheKey}). */
	cached: Map<string, CachedResponse>;
	inflight: Map<string, Promise<Response>>;
	/**
	 * Monotonic counter bumped every time `clearCoalescerCache()` is called.
	 * A shared upstream call snapshots this at start time and only writes
	 * to `cached` on resolve if it still matches — this closes the race
	 * where a request in flight at the moment of invalidation would
	 * otherwise repopulate the cache with stale data.
	 */
	cacheGeneration: number;
	stats: CoalescerStats;
	originalFetch: typeof fetch;
}

const DEFAULT_PATH = "/api/auth/session";
const DEFAULT_TTL_MS = 1500;

const EMPTY_STATS: CoalescerStats = {
	hits: 0,
	misses: 0,
	coalesced: 0,
	cacheClears: 0,
};

let state: InstallState | null = null;

function resolvePaths(options: FetchCoalescerOptions): string[] {
	if (options.paths !== undefined && options.paths.length > 0) {
		return options.paths.slice();
	}
	return [options.path ?? DEFAULT_PATH];
}

function canFastPathRelativePathnames(paths: string[]): boolean {
	return paths.every((p) => !/^https?:\/\//i.test(p));
}

function resolveRequestUrl(input: RequestInfo | URL): URL | null {
	try {
		const raw = extractUrl(input);
		return new URL(raw, window.location.origin);
	} catch {
		return null;
	}
}

/** Stable key for cache + in-flight maps: full URL minus hash. */
function buildCacheKey(url: URL): string {
	return `${url.origin}${url.pathname}${url.search}`;
}

function headersToRecord(headers: Headers): Record<string, string> {
	const record: Record<string, string> = {};
	headers.forEach((value, key) => {
		record[key] = value;
	});
	return record;
}

function extractUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
}

function extractMethod(input: RequestInfo | URL, init?: RequestInit): string {
	if (init?.method) return init.method.toUpperCase();
	if (typeof Request !== "undefined" && input instanceof Request) {
		return input.method.toUpperCase();
	}
	return "GET";
}

function extractSignal(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): AbortSignal | undefined {
	// init.signal takes precedence over a Request's own signal when both are
	// provided, matching native fetch semantics.
	if (init && "signal" in init) return init.signal ?? undefined;
	if (typeof Request !== "undefined" && input instanceof Request) {
		return input.signal;
	}
	return undefined;
}

function extractCacheMode(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): RequestCache | undefined {
	if (init?.cache) return init.cache;
	if (typeof Request !== "undefined" && input instanceof Request) {
		return input.cache;
	}
	return undefined;
}

function extractHeaders(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): Headers | undefined {
	if (init?.headers) return new Headers(init.headers);
	if (typeof Request !== "undefined" && input instanceof Request) {
		return input.headers;
	}
	return undefined;
}

function callerWantsFresh(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): boolean {
	const cacheMode = extractCacheMode(input, init);
	if (
		cacheMode === "no-store" ||
		cacheMode === "reload" ||
		cacheMode === "no-cache"
	) {
		return true;
	}
	const headers = extractHeaders(input, init);
	if (headers) {
		const cc = headers.get("cache-control");
		if (cc && /\b(no-cache|no-store)\b/i.test(cc)) return true;
	}
	return false;
}

function pathnameEndsWithConfiguredPath(
	url: URL,
	sameOrigin: boolean,
	configuredPath: string,
): boolean {
	if (/^https?:\/\//i.test(configuredPath)) {
		let pathUrl: URL;
		try {
			pathUrl = new URL(configuredPath);
		} catch {
			return false;
		}
		return (
			url.origin === pathUrl.origin &&
			url.pathname.endsWith(pathUrl.pathname)
		);
	}
	if (!sameOrigin) return false;
	return url.pathname.endsWith(configuredPath);
}

function matches(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	installed: InstallState,
): boolean {
	const method = extractMethod(input, init);
	if (method !== "GET") return false;

	if (installed.match) {
		const url = resolveRequestUrl(input);
		if (!url) return false;
		const sameOrigin = url.origin === window.location.origin;
		const context: CoalescerMatchContext = { url, method, sameOrigin };
		return installed.match(context);
	}

	// Fast path: same-origin path-only string, no query/fragment, only
	// pathname patterns — avoids `new URL` on the hot path.
	if (
		typeof input === "string" &&
		input.startsWith("/") &&
		!input.startsWith("//") &&
		!input.includes("?") &&
		!input.includes("#") &&
		canFastPathRelativePathnames(installed.paths)
	) {
		for (const p of installed.paths) {
			if (!/^https?:\/\//i.test(p) && input.endsWith(p)) {
				return true;
			}
		}
		return false;
	}

	const url = resolveRequestUrl(input);
	if (!url) return false;
	const sameOrigin = url.origin === window.location.origin;

	for (const p of installed.paths) {
		if (pathnameEndsWithConfiguredPath(url, sameOrigin, p)) {
			return true;
		}
	}
	return false;
}

function buildResponseFromCache(entry: CachedResponse): Response {
	// Statuses 204 and 205 forbid a body per the Fetch spec; the Response
	// constructor throws if one is supplied. NextAuth's session endpoint
	// always returns JSON, but users who dedupe other endpoints via
	// `match` could legitimately hit this.
	const nullBody = entry.status === 204 || entry.status === 205;
	return new Response(nullBody ? null : entry.body, {
		status: entry.status,
		statusText: entry.statusText,
		headers: entry.headers,
	});
}

async function captureResponse(response: Response): Promise<CachedResponse> {
	const clone = response.clone();
	const body = await clone.text();
	return {
		at: Date.now(),
		body,
		status: response.status,
		statusText: response.statusText,
		headers: headersToRecord(response.headers),
	};
}

function makeAbortError(signal: AbortSignal): unknown {
	const reason = (signal as { reason?: unknown }).reason;
	if (reason !== undefined) return reason;
	if (typeof DOMException !== "undefined") {
		return new DOMException("The operation was aborted.", "AbortError");
	}
	const error = new Error("The operation was aborted.");
	error.name = "AbortError";
	return error;
}

function awaitWithSignal<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(makeAbortError(signal));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			reject(makeAbortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Build a detached upstream call that is not tied to any caller's
 * `AbortSignal`. We strip `init.signal` and, if the input is a `Request` with
 * its own signal, rebuild a minimal request using its URL, method, and
 * headers. The actual network request completes regardless of what any
 * individual caller does with its own signal.
 */
function makeDetachedCall(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): [string, RequestInit] {
	const url = extractUrl(input);
	const detached: RequestInit = { method: "GET" };

	const headers = extractHeaders(input, init);
	if (headers) detached.headers = headers;

	const cache = extractCacheMode(input, init);
	if (cache && cache !== "no-store" && cache !== "reload") {
		detached.cache = cache;
	}

	if (init?.credentials) {
		detached.credentials = init.credentials;
	} else if (typeof Request !== "undefined" && input instanceof Request) {
		detached.credentials = input.credentials;
	}

	if (init?.mode) {
		detached.mode = init.mode;
	} else if (typeof Request !== "undefined" && input instanceof Request) {
		detached.mode = input.mode;
	}

	if (init?.redirect) {
		detached.redirect = init.redirect;
	} else if (typeof Request !== "undefined" && input instanceof Request) {
		detached.redirect = input.redirect;
	}

	// Preserve referrer / referrer-policy so auth backends that rely on
	// them (CSRF heuristics, audit logging, referrer-gated endpoints) see
	// the same upstream request the caller would have issued directly.
	if (init?.referrer !== undefined) {
		detached.referrer = init.referrer;
	} else if (typeof Request !== "undefined" && input instanceof Request) {
		detached.referrer = input.referrer;
	}

	if (init?.referrerPolicy) {
		detached.referrerPolicy = init.referrerPolicy;
	} else if (typeof Request !== "undefined" && input instanceof Request) {
		detached.referrerPolicy = input.referrerPolicy;
	}

	return [url, detached];
}

function logDebug(state: InstallState, message: string, extra: object): void {
	if (!state.debug) return;
	// eslint-disable-next-line no-console
	console.debug(`[fetch-coalescer] ${message}`, extra);
}

/**
 * Install the dedupe wrapper around `window.fetch`.
 *
 * Safe to call at module scope in client code — a top-level install runs once
 * per page load and is ready before any React component mounts.
 *
 * Returns an `uninstall` function that restores the original `fetch` and
 * clears any cached response. Most apps never need to uninstall; the wrapper
 * is designed to live for the page's lifetime.
 *
 * Calling `installFetchCoalescer()` a second time is a no-op that only
 * updates `path`, `paths`, `match`, `ttlMs`, and `debug` on the
 * already-installed wrapper. It will not double-wrap `window.fetch`.
 */
export function installFetchCoalescer(
	options: FetchCoalescerOptions = {},
): () => void {
	if (typeof window === "undefined") {
		return () => {
			/* no-op on the server */
		};
	}

	const paths = resolvePaths(options);
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const debug = options.debug ?? false;
	const match = options.match ?? null;

	if (state) {
		state.paths = paths;
		state.match = match;
		state.ttlMs = ttlMs;
		state.debug = debug;
		return createUninstaller(state);
	}

	const installed: InstallState = {
		paths,
		match,
		ttlMs,
		debug,
		cached: new Map(),
		inflight: new Map(),
		cacheGeneration: 0,
		stats: { ...EMPTY_STATS },
		originalFetch: window.fetch.bind(window),
	};
	state = installed;

	window.fetch = async function patchedFetch(
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> {
		if (!state || state !== installed) {
			return installed.originalFetch(input, init);
		}

		if (!matches(input, init, state)) {
			return state.originalFetch(input, init);
		}

		const requestUrl = resolveRequestUrl(input);
		if (!requestUrl) {
			return state.originalFetch(input, init);
		}
		const cacheKey = buildCacheKey(requestUrl);

		if (callerWantsFresh(input, init)) {
			logDebug(state, "caller requested fresh; bypassing dedupe", {
				paths: state.paths,
			});
			return state.originalFetch(input, init);
		}

		const callerSignal = extractSignal(input, init);
		if (callerSignal?.aborted) {
			throw makeAbortError(callerSignal);
		}

		const cachedEntry = state.cached.get(cacheKey);
		if (cachedEntry) {
			if (Date.now() - cachedEntry.at < state.ttlMs) {
				state.stats.hits += 1;
				logDebug(state, "serving cached response", {
					paths: state.paths,
					cacheKey,
					ageMs: Date.now() - cachedEntry.at,
				});
				return buildResponseFromCache(cachedEntry);
			}
			// Expired — remove so the Map cannot grow without bound as keys
			// churn (e.g. many query strings) or paths change between installs.
			state.cached.delete(cacheKey);
		}

		const inflight = state.inflight.get(cacheKey);
		if (inflight) {
			state.stats.coalesced += 1;
			logDebug(state, "joining in-flight request", {
				paths: state.paths,
				cacheKey,
			});
			const shared = await awaitWithSignal(inflight, callerSignal);
			return shared.clone();
		}

		state.stats.misses += 1;

		const [upstreamUrl, upstreamInit] = makeDetachedCall(input, init);
		const upstreamPromise = state.originalFetch(upstreamUrl, upstreamInit);

		// Snapshot the generation at request-start time. If
		// `clearCoalescerCache()` runs before this promise resolves, the
		// generation bumps and we refuse to populate the cache with the
		// now-stale response.
		const startGeneration = state.cacheGeneration;

		// The shared promise includes cache population so that any caller
		// (the initiating one or a joined one) who awaits it is guaranteed
		// the cache is populated and `inflight` is cleared by the time they
		// see the response. The upstream network call itself is detached
		// from every caller's AbortSignal, so individual aborts never kill
		// the shared request.
		const sharedPromise = upstreamPromise.then(async (response) => {
			if (
				state &&
				state === installed &&
				state.cacheGeneration === startGeneration &&
				response.ok
			) {
				try {
					state.cached.set(cacheKey, await captureResponse(response));
				} catch (error) {
					// Body unreadable or already consumed; skip caching this
					// round. Very unlikely for JSON session responses.
					if (state.debug) {
						// eslint-disable-next-line no-console
						console.warn(
							"[fetch-coalescer] failed to buffer response body; skipping cache",
							error,
						);
					}
				}
			}
			return response;
		});

		state.inflight.set(cacheKey, sharedPromise);
		sharedPromise
			.catch(() => {
				// Swallow so we don't trigger an unhandled rejection when
				// the initiating caller has aborted and no one else joined.
			})
			.finally(() => {
				if (state && state.inflight.get(cacheKey) === sharedPromise) {
					state.inflight.delete(cacheKey);
				}
			});

		const response = await awaitWithSignal(sharedPromise, callerSignal);
		return response.clone();
	};

	return createUninstaller(installed);
}

function createUninstaller(installed: InstallState): () => void {
	return function uninstall() {
		if (state === installed && typeof window !== "undefined") {
			window.fetch = installed.originalFetch;
			state = null;
		}
	};
}

/**
 * Clear the in-memory coalescer cache, without uninstalling the wrapper.
 *
 * The next matching request will miss the cache and hit the network. This
 * does not abort any in-flight request; callers already joined to an
 * in-flight upstream will still receive that response.
 *
 * ## When to call this
 *
 * Primarily right after `signOut()` (or `signIn()`), to avoid a short
 * read-after-write window where a fresh `getSession()` could be answered
 * from the stale authenticated response:
 *
 * ```ts
 * import { signOut } from "next-auth/react";
 * import { clearCoalescerCache } from "fetch-coalescer";
 *
 * await signOut({ redirect: false });
 * clearCoalescerCache();
 * ```
 *
 * Without this call, the window is bounded by `ttlMs` (default 1.5 s) and
 * is a UX inconsistency, not a security concern — the server has already
 * revoked the session. But if your app calls `getSession()` or hits
 * `/api/auth/session` directly right after sign-out/in, explicitly
 * clearing the cache makes that read reflect the new state immediately.
 *
 * No-op on the server, or if the wrapper is not installed.
 */
export function clearCoalescerCache(): void {
	if (typeof window === "undefined") return;
	if (!state) return;
	state.cached.clear();
	state.stats.cacheClears += 1;
	// Bump the generation so any request currently in flight refuses to
	// repopulate the cache on resolve. Clear the inflight map so callers
	// arriving after invalidation start a fresh upstream request rather
	// than joining onto a soon-to-be-discarded one. Callers already
	// joined to the old shared promise still receive its response — we
	// just don't let it reach the cache.
	state.cacheGeneration += 1;
	state.inflight.clear();
}

/**
 * Returns a snapshot of dedupe counters, or zeroed stats when the wrapper is
 * not installed or when called on the server.
 *
 * - **hits** — responses served from the TTL cache.
 * - **misses** — new upstream fetches started (not joins).
 * - **coalesced** — callers that awaited an existing in-flight promise.
 * - **cacheClears** — {@link clearCoalescerCache} invocations while installed.
 */
export function getCoalescerStats(): CoalescerStats {
	if (typeof window === "undefined" || !state) {
		return { ...EMPTY_STATS };
	}
	return { ...state.stats };
}

/** @internal Test-only helper to reset module state between tests. */
export function __resetForTests(): void {
	if (state && typeof window !== "undefined") {
		window.fetch = state.originalFetch;
	}
	state = null;
}
