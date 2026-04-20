import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	__resetForTests,
	clearSessionCache,
	getSessionFetchDedupeStats,
	installSessionFetchDedupe,
} from "./dedupe.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
		...init,
	});
}

function makeFetchMock(responses: Array<() => Response | Promise<Response>>) {
	let call = 0;
	return vi.fn(async () => {
		const factory = responses[Math.min(call, responses.length - 1)];
		call += 1;
		return factory();
	});
}

describe("installSessionFetchDedupe", () => {
	let realFetch: typeof fetch;

	beforeEach(() => {
		realFetch = window.fetch;
	});

	afterEach(() => {
		__resetForTests();
		window.fetch = realFetch;
		vi.useRealTimers();
	});

	it("serves repeat GET /api/auth/session from cache within TTL", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const a = await window.fetch("/api/auth/session");
		const b = await window.fetch("/api/auth/session");

		expect(upstream).toHaveBeenCalledTimes(1);
		await expect(a.json()).resolves.toEqual({ user: { id: "1" } });
		await expect(b.json()).resolves.toEqual({ user: { id: "1" } });
	});

	it("re-fetches after the TTL expires", async () => {
		vi.useFakeTimers();

		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: { id: "2" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe({ ttlMs: 1000 });

		await window.fetch("/api/auth/session");
		vi.advanceTimersByTime(1500);
		const second = await window.fetch("/api/auth/session");

		expect(upstream).toHaveBeenCalledTimes(2);
		await expect(second.json()).resolves.toEqual({ user: { id: "2" } });
	});

	it("coalesces concurrent in-flight requests onto one network call", async () => {
		let resolveUpstream!: (response: Response) => void;
		const upstream = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveUpstream = resolve;
				}),
		);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const p1 = window.fetch("/api/auth/session");
		const p2 = window.fetch("/api/auth/session");
		const p3 = window.fetch("/api/auth/session");

		resolveUpstream(jsonResponse({ user: { id: "x" } }));

		const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
		expect(upstream).toHaveBeenCalledTimes(1);
		await expect(r1.json()).resolves.toEqual({ user: { id: "x" } });
		await expect(r2.json()).resolves.toEqual({ user: { id: "x" } });
		await expect(r3.json()).resolves.toEqual({ user: { id: "x" } });
	});

	it("passes through non-matching paths untouched", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ ok: true }),
			() => jsonResponse({ ok: true }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		await window.fetch("/api/other");
		await window.fetch("/api/other");

		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("passes through non-GET requests to the session path untouched", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({}),
			() => jsonResponse({}),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		await window.fetch("/api/auth/session", { method: "POST" });
		await window.fetch("/api/auth/session", { method: "POST" });

		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("does not cache error responses", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ error: "boom" }, { status: 500 }),
			() => jsonResponse({ user: { id: "1" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const a = await window.fetch("/api/auth/session");
		const b = await window.fetch("/api/auth/session");

		expect(upstream).toHaveBeenCalledTimes(2);
		expect(a.status).toBe(500);
		await expect(b.json()).resolves.toEqual({ user: { id: "1" } });
	});

	it("is idempotent — repeat installs do not double-wrap fetch", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();
		installSessionFetchDedupe({ ttlMs: 5000 });

		await window.fetch("/api/auth/session");
		await window.fetch("/api/auth/session");

		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it("honors a custom path option (e.g. basePath)", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: { id: "2" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe({ path: "/my-app/api/auth/session" });

		await window.fetch("/my-app/api/auth/session");
		await window.fetch("/my-app/api/auth/session");
		await window.fetch("/api/auth/session");

		// First two share cache; the third has the default path (not configured), so it hits network.
		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("serves cached responses with readable bodies for each caller", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1", name: "Ada" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const a = await window.fetch("/api/auth/session");
		const bodyA = await a.text();
		const b = await window.fetch("/api/auth/session");
		const bodyB = await b.text();

		expect(bodyA).toBe(bodyB);
	});

	it("uninstall restores original fetch", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: { id: "2" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		const uninstall = installSessionFetchDedupe();
		await window.fetch("/api/auth/session");
		uninstall();

		await window.fetch("/api/auth/session");
		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("aborting one joined caller does not affect other joined callers", async () => {
		let resolveUpstream!: (response: Response) => void;
		const upstream = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveUpstream = resolve;
				}),
		);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const ac = new AbortController();
		const aborted = window.fetch("/api/auth/session", { signal: ac.signal });
		const ok = window.fetch("/api/auth/session");

		ac.abort();

		await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

		resolveUpstream(jsonResponse({ user: { id: "1" } }));

		const res = await ok;
		await expect(res.json()).resolves.toEqual({ user: { id: "1" } });
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it("aborting the first caller does not cancel the shared upstream", async () => {
		let upstreamSignal: AbortSignal | undefined;
		let resolveUpstream!: (response: Response) => void;
		const upstream = vi.fn((_input: unknown, init?: RequestInit) => {
			upstreamSignal = init?.signal ?? undefined;
			return new Promise<Response>((resolve) => {
				resolveUpstream = resolve;
			});
		});
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const ac = new AbortController();
		const firstCaller = window.fetch("/api/auth/session", {
			signal: ac.signal,
		});
		const joined = window.fetch("/api/auth/session");

		ac.abort();
		await expect(firstCaller).rejects.toMatchObject({ name: "AbortError" });

		// Upstream was issued without the caller's signal, so the network
		// request is still live and resolves normally for joined callers.
		expect(upstreamSignal).toBeUndefined();
		resolveUpstream(jsonResponse({ user: { id: "1" } }));

		const res = await joined;
		await expect(res.json()).resolves.toEqual({ user: { id: "1" } });
	});

	it("rejects synchronously when the caller signal is already aborted", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const ac = new AbortController();
		ac.abort();

		await expect(
			window.fetch("/api/auth/session", { signal: ac.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(upstream).not.toHaveBeenCalled();
	});

	it("bypasses dedupe for requests with cache: 'no-store'", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: { id: "2" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		await window.fetch("/api/auth/session");
		const second = await window.fetch("/api/auth/session", {
			cache: "no-store",
		});

		expect(upstream).toHaveBeenCalledTimes(2);
		await expect(second.json()).resolves.toEqual({ user: { id: "2" } });
	});

	it("bypasses dedupe for Cache-Control: no-cache header", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: { id: "2" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		await window.fetch("/api/auth/session");
		const second = await window.fetch("/api/auth/session", {
			headers: { "cache-control": "no-cache" },
		});

		expect(upstream).toHaveBeenCalledTimes(2);
		await expect(second.json()).resolves.toEqual({ user: { id: "2" } });
	});

	it("dedupes cross-origin endpoints when path is an absolute URL", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe({
			path: "https://auth.example.com/api/auth/session",
		});

		await window.fetch("https://auth.example.com/api/auth/session");
		const second = await window.fetch(
			"https://auth.example.com/api/auth/session",
		);

		expect(upstream).toHaveBeenCalledTimes(1);
		await expect(second.json()).resolves.toEqual({ user: { id: "1" } });
	});

	it("does not match cross-origin requests under the default path", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: { id: "2" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		await window.fetch("https://other.example.com/api/auth/session");
		await window.fetch("https://other.example.com/api/auth/session");

		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("clearSessionCache() forces the next request to hit the network (post sign-out flow)", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: null }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const authed = await window.fetch("/api/auth/session");
		await expect(authed.json()).resolves.toEqual({ user: { id: "1" } });

		// Simulate post-signOut() invalidation.
		clearSessionCache();

		const afterSignout = await window.fetch("/api/auth/session");
		await expect(afterSignout.json()).resolves.toEqual({ user: null });
		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("clearSessionCache() is a safe no-op when the wrapper is not installed", () => {
		expect(() => clearSessionCache()).not.toThrow();
	});

	it("clearSessionCache() while a request is in flight prevents the stale response from populating the cache", async () => {
		let resolveFirst!: (r: Response) => void;
		const responses: Array<() => Promise<Response> | Response> = [
			() => new Promise<Response>((r) => {
				resolveFirst = r;
			}),
			() => jsonResponse({ user: null }),
			() => jsonResponse({ user: null }),
		];
		let call = 0;
		const upstream = vi.fn(async () => {
			const factory = responses[Math.min(call, responses.length - 1)];
			call += 1;
			return factory();
		});
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		// Start a request (pretending the user is authenticated).
		const pending = window.fetch("/api/auth/session");

		// Simulate signOut() completing and invalidating the cache while
		// the first request is still in flight.
		clearSessionCache();

		// Now the pre-signout response lands. Joined callers still get it,
		// but it must NOT be written to the cache.
		resolveFirst(jsonResponse({ user: { id: "pre-signout" } }));
		const stale = await pending;
		await expect(stale.json()).resolves.toEqual({
			user: { id: "pre-signout" },
		});

		// Next read must hit the network and see the post-signout state.
		const fresh = await window.fetch("/api/auth/session");
		await expect(fresh.json()).resolves.toEqual({ user: null });
		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("clearSessionCache() mid-flight causes a new caller to start a fresh upstream", async () => {
		let resolveFirst!: (r: Response) => void;
		let resolveSecond!: (r: Response) => void;
		const upstream = vi.fn()
			.mockImplementationOnce(
				() => new Promise<Response>((r) => {
					resolveFirst = r;
				}),
			)
			.mockImplementationOnce(
				() => new Promise<Response>((r) => {
					resolveSecond = r;
				}),
			);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const a = window.fetch("/api/auth/session");
		clearSessionCache();
		const b = window.fetch("/api/auth/session");

		// Two upstream calls should now be in flight.
		expect(upstream).toHaveBeenCalledTimes(2);

		resolveFirst(jsonResponse({ user: { id: "old" } }));
		resolveSecond(jsonResponse({ user: { id: "new" } }));

		await expect((await a).json()).resolves.toEqual({
			user: { id: "old" },
		});
		await expect((await b).json()).resolves.toEqual({
			user: { id: "new" },
		});
	});

	it("serves null-body status responses (204) from cache without throwing", async () => {
		const upstream = makeFetchMock([
			() => new Response(null, { status: 204 }),
			() => new Response(null, { status: 204 }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const first = await window.fetch("/api/auth/session");
		expect(first.status).toBe(204);

		// Second call is served from cache — must not throw on
		// Response construction for a 204 status.
		const second = await window.fetch("/api/auth/session");
		expect(second.status).toBe(204);
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it("preserves referrer and referrerPolicy on the detached upstream call", async () => {
		let capturedInit: RequestInit | undefined;
		const upstream = vi.fn((_input: unknown, init?: RequestInit) => {
			capturedInit = init;
			return Promise.resolve(jsonResponse({ user: { id: "1" } }));
		});
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		await window.fetch("/api/auth/session", {
			referrer: "https://example.com/from",
			referrerPolicy: "no-referrer-when-downgrade",
		});

		expect(capturedInit?.referrer).toBe("https://example.com/from");
		expect(capturedInit?.referrerPolicy).toBe("no-referrer-when-downgrade");
	});

	it("accepts a custom match function", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe({
			match: ({ url, sameOrigin }) =>
				sameOrigin && url.pathname === "/custom/session/route",
		});

		await window.fetch("/custom/session/route");
		await window.fetch("/custom/session/route");

		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it("accepts paths: string[] and dedupes each URL independently", async () => {
		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "a" } }),
			() => jsonResponse({ user: { id: "b" } }),
			() => jsonResponse({ user: { id: "a" } }),
			() => jsonResponse({ user: { id: "b" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe({
			paths: ["/api/auth/session", "/tenant/api/auth/session"],
		});

		await window.fetch("/api/auth/session");
		await window.fetch("/api/auth/session");
		await window.fetch("/tenant/api/auth/session");
		await window.fetch("/tenant/api/auth/session");

		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("getSessionFetchDedupeStats tracks hits, misses, and cacheClears", async () => {
		expect(getSessionFetchDedupeStats()).toEqual({
			hits: 0,
			misses: 0,
			coalesced: 0,
			cacheClears: 0,
		});

		const upstream = makeFetchMock([
			() => jsonResponse({ user: { id: "1" } }),
			() => jsonResponse({ user: { id: "2" } }),
		]);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		await window.fetch("/api/auth/session");
		expect(getSessionFetchDedupeStats().misses).toBe(1);
		expect(getSessionFetchDedupeStats().hits).toBe(0);

		await window.fetch("/api/auth/session");
		expect(getSessionFetchDedupeStats().hits).toBe(1);

		clearSessionCache();
		expect(getSessionFetchDedupeStats().cacheClears).toBe(1);

		await window.fetch("/api/auth/session");
		expect(getSessionFetchDedupeStats().misses).toBe(2);
	});

	it("getSessionFetchDedupeStats increments coalesced for joined in-flight calls", async () => {
		let resolveUpstream!: (r: Response) => void;
		const upstream = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveUpstream = resolve;
				}),
		);
		window.fetch = upstream as unknown as typeof fetch;

		installSessionFetchDedupe();

		const p1 = window.fetch("/api/auth/session");
		const p2 = window.fetch("/api/auth/session");
		resolveUpstream(jsonResponse({ user: { id: "1" } }));

		await Promise.all([p1, p2]);

		expect(getSessionFetchDedupeStats()).toMatchObject({
			misses: 1,
			coalesced: 1,
		});
	});

});
