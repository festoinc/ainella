import { readFileSync } from "node:fs";
import { parse } from "yaml";

function load(
  path = process.env.CREDENTIALS_FILE || "/run/secrets/credentials.yaml",
) {
  try {
    const source = readFileSync(path, "utf8");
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
      return {
        name,
        configured,
        username: account?.get?.("username"),
        password: account?.get?.("password"),
      };
    });
    return { profiles };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { profiles: [] };
    // Parser diagnostics may contain credentials, including the full source line.
    throw Error("Credentials file is unreadable or invalid");
  }
}

export async function listCredentials(path?: string) {
  return {
    profiles: load(path).profiles.map(({ name, configured }) => ({
      name,
      configured,
    })),
  };
}
export async function profileSecrets(
  name: string,
): Promise<Record<string, string>> {
  const account = load().profiles.find((p) => p.name === name);
  if (!account?.configured)
    throw Error(
      "Credential profile unavailable. Check credentials.yaml and select a configured profile with credentials_list.",
    );
  const prefix = "QA_" + name.toUpperCase().replaceAll("-", "_");
  return {
    QA_USERNAME: account.username,
    QA_PASSWORD: account.password,
    [prefix + "_USERNAME"]: account.username,
    [prefix + "_PASSWORD"]: account.password,
  };
}

// Review runs outside an agent job and must protect every mounted account.
export function reviewSecrets(): string[] {
  return load()
    .profiles.flatMap((p) => [p.username, p.password])
    .filter((v): v is string => typeof v === "string" && v.length > 0);
}
