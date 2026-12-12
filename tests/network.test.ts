import { createServer, type RequestListener } from "node:http";
import { chromium } from "playwright";
import { expect, test } from "vitest";
import {
  configureEnvironments,
  networkPolicy,
  policySummary,
} from "../src/network.ts";

const webUrl = "https://example.test/login";
test("new environments default open, legacy policies survive setup edits", () => {
  const targets = configureEnvironments({
    demo: { webUrl, credentialProfile: "demo" },
    locked: { webUrl, allowedMethods: ["POST"] },
  });
  expect(policySummary(targets)).toEqual({
    demo: "allow-all",
    locked: "restricted",
  });
  expect(targets.demo.credentialProfile).toBe("demo");
  const old = { demo: { webUrl } };
  expect(policySummary(old).demo).toBe("restricted");
  expect(configureEnvironments(old, old).demo.networkPolicy).toBe("restricted");
  expect(
    configureEnvironments({ demo: { webUrl, networkPolicy: "allow-all" } }, old)
      .demo.networkPolicy,
  ).toBe("allow-all");
  expect(() =>
    configureEnvironments({
      demo: { webUrl, networkPolicy: "allow-all", allowedMethods: [] },
    }),
  ).toThrow(/allowedMethods/);
  expect(() =>
    configureEnvironments({ demo: { webUrl, networkPolicy: "typo" } }),
  ).toThrow();
  expect(() =>
    configureEnvironments({ demo: { webUrl, apiUrl: "file:///etc" } }),
  ).toThrow();
});

test("restricted policy matches complete origins and fails closed before repository execution", () => {
  const policy = networkPolicy({
    webUrl,
    apiUrl: "https://api.example.test:8443",
    allowedMethods: ["POST"],
  });
  expect(policy.permits(webUrl)).toBe(true);
  expect(policy.permits("https://api.example.test:8443/foo", "POST")).toBe(
    true,
  );
  for (const url of [
    "https://api.example.test",
    "http://example.test",
    "https://example.test.other",
  ])
    expect(policy.permits(url)).toBe(false);
  expect(policy.permits(webUrl, "DELETE")).toBe(false);
  expect(() => policy.requireRunner()).toThrow(/Restricted network policy/);
});

test("browser and API exploration follow the selected network policy", async () => {
  const servers: ReturnType<typeof createServer>[] = [];
  async function serve(handler: RequestListener) {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No port");
    return "http://127.0.0.1:" + address.port;
  }
  const browser = await chromium.launch();
  try {
    const received: string[] = [];
    const other = await serve((req, res) => {
      received.push(req.method + " " + req.url);
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.end("ok");
    });
    const origin = await serve((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(307, { Location: other + "/redirected" });
        return res.end();
      }
      res.setHeader("Content-Type", "text/html");
      res.end("<h1>Demo</h1>");
    });
    const blocked: string[] = [];
    for (const mode of ["restricted", "allow-all"]) {
      const policy = networkPolicy({ webUrl: origin, networkPolicy: mode });
      const page = await policy.openPage(browser, (message) =>
        blocked.push(message),
      );
      await page.goto(origin);
      for (const url of [other + "/resource", origin + "/redirect"]) {
        const ok = await page.evaluate(
          (url) =>
            fetch(url).then(
              (r) => r.ok,
              () => false,
            ),
          url,
        );
        expect(ok).toBe(mode === "allow-all");
      }
      if (mode === "restricted") {
        expect(received).toEqual([]);
        expect(blocked).toHaveLength(2);
      } else {
        policy.requireRunner();
        expect(policy.permits("file:///etc")).toBe(false);
        for (const method of ["POST", "PATCH", "DELETE", "PROPFIND"]) {
          expect(policy.permits(other, method)).toBe(true);
          expect((await page.request.fetch(other, { method })).ok()).toBe(true);
        }
        expect(received).toEqual([
          "GET /resource",
          "GET /redirected",
          "POST /",
          "PATCH /",
          "DELETE /",
          "PROPFIND /",
        ]);
      }
      await page.close();
    }
  } finally {
    await browser.close();
    for (const server of servers) server.close();
  }
}, 30000);
