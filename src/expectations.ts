import { ts } from "ts-morph";
import { urlGuidance } from "./guidance.ts";
export function locate(source: string, id: string, single = false) {
  const tree = ts.createSourceFile(
    "spec.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  if ((tree as any).parseDiagnostics.length)
    throw Error("Invalid TypeScript in Playwright spec");
  const matches: { title: string; start: number; end: number }[] = [];
  const pattern = new RegExp("(?:^|[^\\w-])" + id + "(?=$|[^\\w-])");
  function visit(n: ts.Node) {
    if (ts.isExpressionStatement(n) && ts.isCallExpression(n.expression)) {
      const call = n.expression;
      const title = call.arguments[0];
      if (
        /^test(?:\.(?:skip|fixme|only))?$/.test(
          call.expression.getText(tree),
        ) &&
        title &&
        ts.isStringLiteralLike(title) &&
        pattern.test(title.text) &&
        call.arguments.length >= 2
      ) {
        if (!ts.isSourceFile(n.parent) && !ts.isBlock(n.parent))
          throw Error("Unsupported conditional test declaration");
        matches.push({
          title: title.text,
          start: n.getStart(tree),
          end: n.end,
        });
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(tree);
  if (
    matches.length !== 1 ||
    (single &&
      (tree.statements.length !== 1 ||
        tree.statements[0].getStart(tree) !== matches[0].start))
  )
    throw Error(
      "Expected one static Playwright test declaration with the scenario ID in its title",
    );
  return matches[0];
}

export type Step = {
  action: string;
  expected?: string;
  expectedPath?: string;
  noRequestPath?: string;
};

export const expectationGuide = `For every step with expected, use a separate top-level await test.step("N. exact expected text", async () => { ... }) with a direct Playwright expect assertion inside. N is the one-based YAML step index. Keep the saved expectation unchanged. Use toBeDisabled() for disabled controls, separately for empty and username-only states. Never catch click or assertion failures. For steps with expectedPath or noRequestPath put // ainella:check N on its own line inside the step after other assertions. It expands to an exact pathname check or an observed empty submission using the submit Locator named submit. Preserve generated checks. Preserve other tests in shared files. ${urlGuidance}`;

export const noRequest = (text: string) =>
  /\b(?:login|log in|sign.in|auth(?:entication)?)\b/i.test(text) &&
  /\b(no|without|never|not|doesn't|zero)\b.*\b(requests?|calls?)\b|\b(requests?|calls?)\b.*\b(not|never|none|zero)\b/i.test(
    text,
  );

export function checks(step: Step, n: number) {
  const code: string[] = [];
  if (step.expectedPath)
    code.push(
      `expect(new URL(page.url()).pathname).toBe(${JSON.stringify(step.expectedPath)});`,
    );
  if (step.noRequestPath)
    code.push(`let loginRequests = 0;
const observeLogin = (request: import("@playwright/test").Request) => {
  if (new URL(request.url()).pathname === ${JSON.stringify(step.noRequestPath)}) loginRequests++;
};
page.on("request", observeLogin);
try {
  await submit.click({ force: true });
  await page.waitForTimeout(500);
  expect(loginRequests).toBe(0);
} finally {
  page.off("request", observeLogin);
}`);
  if (code.length)
    code.push(`test.info().annotations.push({ type: "ainella-check-${n}" });`);
  return code.join("\n");
}

export function expandChecks(source: string, steps: Step[]) {
  return source.replace(
    /^([ \t]*)\/\/ ainella:check (\d+)[ \t]*$/gm,
    (_, indent, index) => {
      const step = steps[Number(index) - 1];
      if (!step || !checks(step, Number(index)))
        throw Error("No saved path check for step " + index);
      return checks(step, Number(index)).replace(/^/gm, indent);
    },
  );
}

export function validateChecks(source: string, id: string, steps: Step[]) {
  if (!steps.some((s) => s.expected || s.expectedPath || s.noRequestPath))
    return;
  const { start, end } = locate(source, id);
  const test = source.slice(start, end).replace(/^[ \t]+/gm, "");
  const missing: string[] = [];
  steps.forEach((s, i) => {
    const code = checks(s, i + 1);
    if (
      (s.expected && noRequest(s.expected) && !s.noRequestPath) ||
      (code && !test.includes(code.replace(/^[ \t]+/gm, "")))
    )
      missing.push(
        i +
          1 +
          ". " +
          s.expected +
          (code
            ? " (insert // ainella:check " + (i + 1) + ")"
            : " (record noRequestPath in YAML)"),
      );
  });
  if (missing.length)
    throw Error("Unverified expectations: " + missing.join("; "));
}

export function uncovered(
  steps: Step[],
  annotations: { type: string; description?: string }[],
) {
  const actual = new Map<string, string[]>();
  for (const a of annotations)
    if (a.type === "ainella-step" && a.description) {
      const [title, matchers] = JSON.parse(a.description);
      actual.set(title, matchers);
    }
  return steps.flatMap((step, i) => {
    if (!step.expected) return [];
    const title = i + 1 + ". " + step.expected;
    const matchers = actual.get(title);
    if (
      !matchers?.length ||
      (/\bdisabled\b/i.test(step.expected) &&
        !matchers.includes("toBeDisabled")) ||
      ((step.expectedPath || step.noRequestPath) &&
        !annotations.some((a) => a.type === "ainella-check-" + (i + 1)))
    )
      return [title];
    return [];
  });
}
