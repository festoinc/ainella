import { z } from "zod";
const text = z.string().min(1);
const schemas = {
  read: { path: text },
  write: { path: text, content: z.string() },
  navigate: { url: z.url() },
  click: { selector: text },
  fill: { selector: text, value: z.string() },
  api: {
    url: z.url(),
    method: z
      .string()
      .regex(/^[A-Z]+$/)
      .optional(),
    headers: z.record(z.string(), z.string()).optional(),
  },
  verify: {},
  wait: { question: text },
  finish: {},
};
export function parseAction(raw: string) {
  let action;
  try {
    action = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  } catch {}
  if (typeof action?.op !== "string" || !Object.hasOwn(schemas, action.op))
    throw Error(
      'Unsupported model action. Return {"op":"navigate","url":"https://example.org"} using one of the listed operations.',
    );
  const result = z
    .object(schemas[action.op as keyof typeof schemas])
    .safeParse(action);
  if (!result.success)
    throw Error(
      "Invalid fields for " +
        action.op +
        ". Check " +
        result.error.issues.map((i) => i.path[0]).join(", "),
    );
  return action;
}
export function describe(a: any) {
  switch (a.op) {
    case "navigate":
      return "Opening " + new URL(a.url).hostname;
    case "click":
      return "Clicking a page control";
    case "fill":
      return a.value.includes("{{QA_")
        ? "Entering account credentials"
        : "Filling a form field";
    case "api":
      return (
        "Sending " + (a.method || "GET") + " to " + new URL(a.url).hostname
      );
    case "read":
      return "Reviewing " + a.path;
    case "write":
      return "Writing " + a.path;
    case "verify":
      return "Checking TypeScript and running Playwright";
    default:
      return "";
  }
}
