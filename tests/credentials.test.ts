import { expect, test, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  listCredentials,
  profileSecrets,
  reviewSecrets,
} from "../src/credentials.ts";
test("credential inventory returns only metadata and suppresses YAML diagnostics", async () => {
  const dir = await mkdtemp(tmpdir() + "/profiles-");
  const path = dir + "/credentials.yaml";
  try {
    expect(await listCredentials(path)).toEqual({ profiles: [] });
    await writeFile(
      path,
      `accounts:
  standard_user: {username: user@example.org, password: "0123"}
  admin: {username: root, password: private}
  incomplete: {username: root, password: " "}
  missing:
`,
    );
    const fields = [
      { name: "username", configured: true, supported: true },
      { name: "password", configured: true, supported: true },
    ];
    expect(await listCredentials(path)).toEqual({
      profiles: [
        { name: "standard_user", configured: true, fields },
        { name: "admin", configured: true, fields },
        {
          name: "incomplete",
          configured: false,
          fields: [fields[0], { ...fields[1], configured: false }],
        },
        { name: "missing", configured: false, fields: [] },
      ],
    });
    for (const value of [
      "accounts: [private",
      "accounts: {sample: {invalid.key: hidden}}",
      "password: private",
      "accounts: {admin: {}, admin: {}}",
    ]) {
      await writeFile(path, value);
      await expect(listCredentials(path)).rejects.toThrow(
        /^Credentials file is unreadable or invalid$/,
      );
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("static OTP is scoped to the selected account and preserves leading zeros", async () => {
  const dir = await mkdtemp(tmpdir() + "/static-otp-");
  const path = dir + "/credentials.yaml";
  vi.stubEnv("CREDENTIALS_FILE", path);
  try {
    await writeFile(
      path,
      `accounts:
  sample: {username: user, password: secret, OTP: "002489"}
  other: {username: user, password: secret, OTP: ""}
  invalid: {username: user, password: secret, OTP: "not-a-code"}
`,
    );
    const { profiles } = await listCredentials();
    expect(
      profiles.map((p) => p.fields.find((f) => f.name === "OTP")?.configured),
    ).toEqual([true, false, false]);
    expect(JSON.stringify(profiles)).not.toContain("002489");
    expect((await profileSecrets("sample")).QA_OTP).toBe("002489");
    expect(await profileSecrets("other")).not.toHaveProperty("QA_OTP");
    expect(await profileSecrets("invalid")).not.toHaveProperty("QA_OTP");
    expect(reviewSecrets()).toContain("002489");
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
