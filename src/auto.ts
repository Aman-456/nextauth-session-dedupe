/**
 * Side-effect entry point. Importing this module installs the session-fetch
 * dedupe with default options immediately:
 *
 * ```ts
 * // e.g. in a Next.js "use client" module at the top of the tree
 * import "nextauth-session-dedupe/auto";
 * ```
 *
 * Use the named entry point (`import { installSessionFetchDedupe }`) if you
 * need to pass options.
 */

import { installSessionFetchDedupe } from "./dedupe.js";

if (typeof window !== "undefined") {
	installSessionFetchDedupe();
}
