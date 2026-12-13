import type { Page, Request } from "playwright";
import { clean } from "./core.ts";

export type Category =
  | "response"
  | "http"
  | "transport"
  | "timeout"
  | "policy"
  | "application"
  | "browser";
type Observation = {
  step: number;
  action: string;
  category: Category;
  method?: string;
  origin?: string;
  status?: number;
  durationMs?: number;
  decision?: "allowed" | "blocked";
  count: number;
};
const descriptions: Record<Category, string> = {
  policy: "Network policy blocked the request.",
  transport: "Request failed at the transport layer.",
  timeout: "The operation timed out.",
  http: "An HTTP error response was received.",
  application: "The page displayed an error.",
  browser: "The page raised a browser script error.",
  response: "An HTTP response was received.",
};
export const visibleError =
  /\b(network error|failed to fetch|something went wrong|unable to connect|connection failed|request failed|invalid credentials|login failed|sign.in failed)\b/i;
export const timedOut = (value: unknown) =>
  /TimeoutError|timed?\s*out|ERR_TIMED_OUT/i.test(String(value));
const safeMethod =
  /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE|PROPFIND|PROPPATCH|MKCOL|COPY|MOVE|LOCK|UNLOCK)$/;

export class Evidence {
  private records: Observation[] = [];
  private step = 0;
  private action = "";
  private omitted = 0;
  private requests = new WeakMap<
    Request,
    { start: number; step: number; action: string }
  >();
  begin(action: string) {
    this.action = action;
    this.step++;
  }
  private add(
    fields: Omit<Observation, "step" | "action" | "count">,
    at = { step: this.step, action: this.action },
  ) {
    const same = this.records.find(
      (x) =>
        x.step === at.step &&
        x.category === fields.category &&
        x.origin === fields.origin &&
        x.method === fields.method &&
        x.status === fields.status,
    );
    if (same) {
      same.count++;
      return;
    }
    if (this.records.length >= 8) {
      this.omitted++;
      const i = this.records.findIndex((x) => x.category === "response");
      if (i < 0 || fields.category === "response") return;
      this.records.splice(i, 1);
    }
    this.records.push({
      step: at.step,
      action: at.action,
      ...fields,
      count: 1,
    });
  }
  signal(category: "application" | "browser" | "timeout") {
    this.add({ category });
  }
  request(
    method: string,
    url: string,
    duration: number,
    status?: number,
    failure?: "policy" | "timeout" | "transport",
    at?: { step: number; action: string },
  ) {
    if (!URL.canParse(url)) return;
    const parsed = new URL(url);
    if (!["https:", "http:", "ws:", "wss:"].includes(parsed.protocol)) return;
    this.add(
      {
        method: safeMethod.test(method) ? method : "OTHER",
        origin: clean(parsed.origin).slice(0, 200),
        durationMs: Math.max(0, Math.round(duration)),
        status: status && status >= 100 && status <= 599 ? status : undefined,
        category: failure ?? (status && status >= 400 ? "http" : "response"),
        decision: failure === "policy" ? "blocked" : "allowed",
      },
      at,
    );
  }
  blocked(req: Request) {
    const at = this.requests.get(req);
    this.requests.delete(req);
    this.request(
      req.method(),
      req.url(),
      at ? Date.now() - at.start : 0,
      undefined,
      "policy",
      at,
    );
  }
  observe(page: Page) {
    page.on("request", (req) =>
      this.requests.set(req, {
        step: this.step,
        action: this.action,
        start: Date.now(),
      }),
    );
    page.on("response", (res) => {
      const req = res.request(),
        at = this.requests.get(req);
      if (!at) return;
      this.requests.delete(req);
      this.request(
        req.method(),
        req.url(),
        Date.now() - at.start,
        res.status(),
        undefined,
        at,
      );
    });
    page.on("requestfailed", (req) => {
      const at = this.requests.get(req);
      if (!at) return;
      this.requests.delete(req);
      this.request(
        req.method(),
        req.url(),
        Date.now() - at.start,
        undefined,
        timedOut(req.failure()?.errorText) ? "timeout" : "transport",
        at,
      );
    });
    page.on("pageerror", () => this.signal("browser"));
  }
  drain() {
    if (!this.records.length) return;
    const events = this.records;
    const omitted = this.omitted;
    this.records = [];
    this.omitted = 0;
    const reasons = [...new Set(events.map((e) => e.category))]
      .filter((c) => c !== "response")
      .map((c) => descriptions[c]);
    const success = events.some(
      (e) => e.status && e.status >= 200 && e.status < 300,
    );
    if (success && events.some((e) => e.category === "application"))
      reasons.push("HTTP success does not confirm application success.");
    if (reasons.length) reasons.push("The cause is unconfirmed.");
    return {
      events,
      omitted,
      summary: reasons.join(" ") || descriptions.response,
    };
  }
}
export type Summary = NonNullable<ReturnType<Evidence["drain"]>>;
