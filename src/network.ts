import { sessionPath } from "./authentication.ts";
import type { Browser, Request } from "playwright";
import { z } from "zod";

export const httpMethod = z.string().regex(/^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]*$/);
const environment = z
  .object({
    webUrl: z.url({ protocol: /^https?$/ }).optional(),
    sessionCheck: sessionPath.optional(),
    apiUrl: z.url({ protocol: /^https?$/ }).optional(),
    networkPolicy: z.enum(["allow-all", "restricted"]).optional(),
    allowedMethods: z.array(httpMethod).optional(),
  })
  .loose()
  .refine((t) => t.webUrl || t.apiUrl, "Supply webUrl or apiUrl");

// Only setup can opt a new environment into open access. Existing YAML without
// a policy must retain the old exploration rules, even after unrelated edits.
export function configureEnvironments(
  input: unknown,
  previous: Record<string, unknown> = {},
) {
  const targets = z.record(z.string().min(1), environment).parse(input);
  if (!Object.keys(targets).length)
    throw Error("Supply at least one environment");
  for (const [name, t] of Object.entries(targets)) {
    const old = Object.hasOwn(previous, name) ? previous[name] : undefined;
    t.networkPolicy ??=
      t.allowedMethods !== undefined
        ? "restricted"
        : old
          ? networkPolicy(old).mode
          : "allow-all";
    if (t.networkPolicy === "allow-all" && t.allowedMethods !== undefined)
      throw Error("Remove allowedMethods for allow-all or select restricted.");
    if (old && t.networkPolicy === "restricted")
      t.allowedMethods ??= environment.parse(old).allowedMethods;
  }
  return targets;
}

export function networkPolicy(input: unknown) {
  const target = environment.parse(input);
  const mode = target.networkPolicy ?? "restricted";
  if (mode === "allow-all" && target.allowedMethods !== undefined)
    throw Error("Remove allowedMethods for allow-all or select restricted.");
  const origins = new Set(
    [target.webUrl, target.apiUrl].flatMap((url) =>
      url ? [new URL(url).origin] : [],
    ),
  );
  const methods = new Set([
    "GET",
    "HEAD",
    "OPTIONS",
    ...(target.allowedMethods ?? []),
  ]);
  function permits(url: string, method = "GET") {
    const parsed = new URL(url);
    return (
      ["http:", "https:"].includes(parsed.protocol) &&
      (mode === "allow-all" ||
        (origins.has(parsed.origin) && methods.has(method)))
    );
  }
  return {
    mode,
    permits,
    requireRunner() {
      if (mode === "restricted")
        throw Error(
          "Restricted network policy cannot be enforced on repository code. Automated execution stopped before launching tools. Use manual exploration or explicitly configure networkPolicy=allow-all for a trusted test environment.",
        );
    },
    async openPage(
      browser: Browser,
      blocked: (message: string, request: Request) => void,
    ) {
      if (mode === "allow-all") return browser.newPage();
      const page = await browser.newPage({ serviceWorkers: "block" });
      const context = page.context();
      await context.routeWebSocket("**/*", (socket) => socket.close());
      await context.route("**/*", async (route) => {
        const req = route.request();
        const origin = new URL(req.url()).origin;
        if (!permits(req.url(), req.method())) {
          blocked(
            `Blocked ${req.method()} ${origin}. Check webUrl, apiUrl and allowedMethods.`,
            req,
          );
          return route.abort();
        }
        // Chromium can follow a redirected request without another route event.
        // Never hand an unchecked redirect back to the browser.
        try {
          const response = await route.fetch({ maxRedirects: 0 });
          if (
            response.status() >= 300 &&
            response.status() < 400 &&
            response.headers().location
          ) {
            blocked(
              `Blocked redirect from ${origin}. Open the approved destination directly.`,
              req,
            );
            await route.abort();
          } else await route.fulfill({ response });
        } catch {
          await route.abort().catch(() => {});
        }
      });
      return page;
    },
  };
}

export function policySummary(targets: Record<string, unknown> = {}) {
  return Object.fromEntries(
    Object.entries(targets).map(([name, target]) => [
      name,
      networkPolicy(target).mode,
    ]),
  );
}
