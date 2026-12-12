import { readFile } from "node:fs/promises";
import { parse } from "yaml";

export async function listCredentials(
  path = process.env.CREDENTIALS_FILE || "/run/secrets/credentials.yaml",
) {
  try {
    const source = await readFile(path, "utf8");
    const doc = parse(source, {
      mapAsMap: true,
      maxAliasCount: 0,
      logLevel: "error",
    });
    const accounts = doc instanceof Map && doc.get("accounts");
    if (!(accounts instanceof Map)) throw Error();
    const profiles = Array.from(accounts, ([name, account]) => {
      if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name))
        throw Error();
      const configured =
        account instanceof Map &&
        ["username", "password"].every((key) => {
          const value = account.get(key);
          return typeof value === "string" && value.trim().length > 0;
        });
      return { name, configured };
    });
    return { profiles };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { profiles: [] };
    // Parser diagnostics may contain credentials, including the full source line.
    throw Error("Credentials file is unreadable or invalid");
  }
}
