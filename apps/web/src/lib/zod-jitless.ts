import { config } from "zod/v4/core";

/**
 * Turns off zod 4's `new Function`, on import. Circle's App Kit and its viem adapter validate with zod, which probes
 * for eval and then compiles its object schemas with it. The content security policy allows no eval
 * (lib/security-headers.ts), so each of those calls is a violation: only a report while that policy is report-only, but
 * one from every visitor who opens Swap or Bridge. Without the compiled path zod checks the same things in a plain loop.
 *
 * zod reads the setting while a schema is being built, and the kits build theirs as they load, so this has to run before
 * any @circle-fin module does. The manifests of Swap and Bridge, the only two ways in, therefore wait for it before they
 * `import()` their window. That order can't be lost to reordered imports, as a first `import` line in the window could.
 * zod-jitless.test.ts fails on any other way in, and e2e/swap-bridge.spec.ts watches a browser for violations.
 *
 * Never import it statically from a page or a manifest: that would put zod in every page's first load.
 */
config({ jitless: true });
