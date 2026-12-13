import { z } from "zod";
import type { Page } from "playwright";

export const visibleError =
  /\b(network error|failed to fetch|something went wrong|unable to connect|connection failed|request failed|invalid credentials|login failed|sign.in failed)\b/i;
export const sessionPath = z
  .string()
  .regex(/^\/[a-zA-Z0-9_/-]+$/)
  .refine((p) => !p.includes("//"));
export const authentication = z
  .object({
    profile: z.string().min(1),
    success: z
      .union([
        z.strictObject({ landmark: z.string().trim().min(1).max(120) }),
        z.strictObject({ sessionPath }),
      ])
      .optional(),
  })
  .loose();
export type Criterion = NonNullable<z.infer<typeof authentication>["success"]>;

type LoginScenario = {
  id?: string;
  title?: string;
  surface?: string;
  authentication?: { profile?: string; success?: Criterion };
};
type Environment = { sessionCheck?: string; webUrl?: string; apiUrl?: string };
// Intent from the id and title only. A navigation scenario can reuse the
// session criterion without being a login scenario, so the recorded
// authentication.success must not turn it into one.
export function loginIntent(s: LoginScenario) {
  const intent = [s.id, s.title].join(" ").replace(/[-_]/g, " ");
  return (
    /\b(log ?in|sign ?in|authentication|authenticate|authenticated session)\b/i.test(
      intent,
    ) &&
    !/\b(invalid|incorrect|wrong|unsuccessful|fail\w*|negative|reject\w*|denied|missing|required|empty|blank|validation|expired|locked|unauthorized|error|logout|sign out|form|page|forgot|reset)\b/i.test(
      intent,
    )
  );
}
export function positiveLogin(s: LoginScenario) {
  return !!s.authentication?.success || loginIntent(s);
}

export class AuthStop extends Error {
  readonly blocked: boolean;
  constructor(message: string, blocked = false) {
    super(message);
    this.blocked = blocked;
  }
}
// A rejected code is reported by the form itself. Only an alert that names a
// problem counts: scanning the whole page flags ordinary helper copy such as
// "if the code has expired", which blocks a valid code.
export function verificationRejection(snapshot: string) {
  return (
    snapshot
      .split("\n")
      .map((line) => line.trim())
      .find(
        (line) =>
          /^-\s*(?:alert|status)\b/i.test(line) &&
          /\b(?:invalid|incorrect|wrong|expired|rejected)\b/i.test(line),
      ) ?? null
  );
}
export const otpMessage =
  "Verification is incomplete. Check the selected profile’s static OTP in credentials.yaml or provide an approved test session. Do not retry the code.";
export const dependencyMessage =
  "Authentication dependency is unapproved. Review the environment and approve the required dependency.";
export const challenge =
  /\b(otp|check your email[\s\S]{0,500}\b(?:verify|resend)|one[- ]time (?:password|code|passcode)|verification code|enter (?:the |your )?(?:security|authentication) code|two[- ]factor authentication)\b/i;
const loginError = new RegExp(
  visibleError.source +
    "|\\b(?:invalid (?:login|password|username)|incorrect (?:password|username)|access denied|unauthorized|internal server error|page not found|authentication failed|login error|bad credentials)\\b",
  "i",
);
// A scenario that is *named* as a login test must record the criterion. A
// follow-up scenario may mention sign-in in its title without being a login
// test, so the strict requirement uses the leading phrase only.
export function loginOnly(s: LoginScenario) {
  const name = [s.id, s.title]
    .join(" ")
    .replace(/[-_]/g, " ")
    .toLowerCase();
  return (
    /^(?:auth\s+)?(?:(?:successful|valid|approved|default|standard)\s+)?(?:login|log in|sign ?in|signin|authentication)\b/.test(
      name,
    ) &&
    !/\b(invalid|incorrect|wrong|unsuccessful|fail\w*|negative|reject\w*|denied|expired|locked|unauthorized|error|forgot|reset)\b/.test(
      name,
    )
  );
}
export const missingCriterion =
  "Re-plan login with an observed authentication.success landmark or approved sessionPath.";
export function criterion(
  s: LoginScenario,
  target: Environment,
): Criterion | undefined {
  const check = s.authentication?.success;
  if (check && "landmark" in check && s.surface === "api")
    throw new AuthStop(
      "Configure an approved sessionCheck for API login.",
      true,
    );
  if (
    check &&
    "sessionPath" in check &&
    target.sessionCheck !== check.sessionPath
  )
    throw new AuthStop(dependencyMessage, true);
  return check;
}

export async function confirmLogin(
  page: Page,
  check: Criterion,
  target: Environment,
  before: string | undefined,
  blocked: boolean,
) {
  const body = await page.locator("body").ariaSnapshot();
  if (challenge.test(body)) throw new AuthStop(otpMessage, true);
  if (loginError.test(body))
    throw new AuthStop("The application displayed a login error.");
  if (before === undefined)
    throw new AuthStop(
      "Use the selected credentials.yaml profile to observe authentication first.",
      true,
    );
  if ("landmark" in check) {
    if (before.includes(check.landmark))
      throw Error("Choose a landmark absent before login.");
    if (await page.getByText(check.landmark, { exact: true }).isVisible())
      return;
  } else {
    if (target.sessionCheck !== check.sessionPath)
      throw new AuthStop(dependencyMessage, true);
    const response = await page.request.get(
      new URL(check.sessionPath, target.apiUrl || target.webUrl).href,
      { maxRedirects: 0, timeout: 10000 },
    );
    if (
      response.ok() &&
      (await response.json().catch(() => null))?.authenticated === true
    )
      return;
  }
  if (blocked) throw new AuthStop(dependencyMessage, true);
  throw new AuthStop("No positive evidence of an authenticated session.");
}

// Expand once when writing the spec so the repository remains runnable without Ainella.
export const marker = "// ainella:assert-authenticated";
// The landmark assertion retries while the page settles, so it must come first:
// scanning for a challenge before it blocks a login that is still completing.
// A genuine failure is rethrown unless the page really is stuck on a challenge.
export function assertion(check: Criterion, surface: string) {
  const ui = surface !== "api";
  const proof =
    "landmark" in check
      ? `try {
  await expect(page.getByText(${JSON.stringify(check.landmark)}, { exact: true })).toBeVisible();
} catch (error) {
  if (${challenge}.test(await page.locator("body").ariaSnapshot()))
    throw new Error(${JSON.stringify(otpMessage)});
  throw error;
}`
      : `const session = await ${ui ? "page.request" : "request"}.get(new URL(${JSON.stringify(check.sessionPath)}, process.env.API_URL || process.env.BASE_URL).href, { maxRedirects: 0 });
expect(session.ok()).toBe(true);
expect((await session.json()).authenticated).toBe(true);`;
  return (
    proof + '\ntest.info().annotations.push({ type: "ainella-authenticated" });'
  );
}
