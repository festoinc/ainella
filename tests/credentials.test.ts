import { expect, test } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { listCredentials } from "../src/credentials.ts";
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
    expect(await listCredentials(path)).toEqual({
      profiles: [
        { name: "standard_user", configured: true },
        { name: "admin", configured: true },
        { name: "incomplete", configured: false },
        { name: "missing", configured: false },
      ],
    });
    for (const value of [
      "accounts: [private",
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
