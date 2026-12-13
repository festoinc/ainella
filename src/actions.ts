import { httpMethod } from "./network.ts";
import type { Page } from "playwright";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
const text = z.string().min(1);
export const planningPath = text.regex(
  /^\.ainella\/scenarios\/(?:[\w-]+\/)*[\w-]+\.yaml$/,
);
const url = z.url({ protocol: /^https?$/ });
const locatorFields = {
  role: z
    .enum([
      "button",
      "textbox",
      "link",
      "checkbox",
      "heading",
      "radio",
      "searchbox",
      "combobox",
      "option",
      "menuitem",
      "tab",
      "switch",
      "spinbutton",
      "img",
      "dialog",
      "row",
      "cell",
      "listitem",
      "navigation",
      "main",
      "slider",
    ])
    .optional(),
  name: text.optional(),
  exact: z.boolean().optional(),
  label: text.optional(),
  selector: text
    .optional()
    .describe("Fallback CSS only, never accessibility snapshot syntax"),
};
export function locatorFor(page: Page, a: z.infer<typeof locatorSchema>) {
  if (
    [a.selector, a.role, a.label].filter(Boolean).length !== 1 ||
    (a.name && !a.role)
  )
    throw Error(
      "Choose one role with optional name, a label, or a CSS selector",
    );
  const exact = a.exact ?? true;
  if (a.role) return page.getByRole(a.role, { name: a.name, exact });
  if (a.label) return page.getByLabel(a.label, { exact });
  return page.locator(a.selector!);
}
const locatorSchema = z.object(locatorFields);
const definitions = {
  read: [
    "Inspect a repository-relative file. Reuse earlier results for unchanged files.",
    { path: text },
  ],
  navigate: ["Open an approved URL and inspect the page.", { url }],
  snapshot: [
    "Inspect the current page after a change without reloading it.",
    {},
  ],
  click: [
    "Click by role and accessible name, label, or fallback CSS selector.",
    locatorFields,
  ],
  fill: [
    "Fill a field. Reference credentials as {{credentials.username}} and {{credentials.password}} from the selected credentials.yaml profile.",
    { ...locatorFields, value: z.string() },
  ],
  api: [
    "Call an approved API. Use uppercase methods and credential placeholders.",
    {
      url,
      method: httpMethod.optional(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.unknown().optional(),
    },
  ],
  write: [
    "Save the complete UTF-8 content of a scenario or test file.",
    { path: text, content: text },
  ],
  verify: [
    "Verify the linked scenario test. A successful implementation completes automatically.",
    {},
  ],
  wait: [
    "Pause for a specific missing requirement. Never ask for secrets.",
    { question: text },
  ],
  finish: [
    "Complete the job with evidence. For test runs include result, and for evaluations include ordered scores and reasons.",
    {
      summary: text.optional(),
      result: z
        .enum(["passed", "failed", "blocked", "inconclusive"])
        .optional(),
      scores: z.array(z.number().min(0).max(100)).optional(),
      reasons: z.array(text).optional(),
      evidence: z
        .array(z.object({ step: z.number().int().positive(), quote: text }))
        .optional(),
    },
  ],
} as const;

export function qaTools(
  phase: string,
  dispatch: (action: any) => Promise<string>,
) {
  const tools: ToolSet = {};
  for (const [op, [description, fields]] of Object.entries(definitions)) {
    if (
      op === "write" &&
      !["test_planning", "test_implementation", "test_fix_update"].includes(
        phase,
      )
    )
      continue;
    if (
      op === "verify" &&
      !["test_implementation", "test_fix_update"].includes(phase)
    )
      continue;
    tools[op] = tool({
      description:
        phase === "test_planning" && op === "write"
          ? "Save a complete YAML scenario under .ainella/scenarios/ after actual investigation."
          : description,
      inputSchema:
        phase === "test_planning" && op === "write"
          ? z.strictObject({ path: planningPath, content: text })
          : z.strictObject(fields),
      execute: async (input) => dispatch({ ...input, op }),
    });
  }
  return tools;
}
export function describe(a: any) {
  switch (a.op) {
    case "navigate":
      return "Opening " + new URL(a.url).hostname;
    case "snapshot":
      return "Inspecting the current page";
    case "click":
      return "Clicking a page control";
    case "fill":
      return a.value.includes("{{credentials.") || a.value.includes("{{QA_")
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
