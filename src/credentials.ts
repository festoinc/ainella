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
      const code = account?.get?.("OTP");
      const otp =
        (typeof code === "string" || typeof code === "number") &&
        /^\d{4,8}$/.test(String(code))
          ? String(code)
          : undefined;
      const fields = Array.from(
        account instanceof Map ? account : new Map(),
        ([key, value]) => {
          if (typeof key !== "string" || !/^[a-zA-Z0-9_-]+$/.test(key))
            throw Error();
          const supported =
            key === "username" || key === "password" || key === "OTP";
          const configured =
            key === "OTP"
              ? !!otp
              : typeof value === "string"
                ? !!value.trim()
                : !supported &&
                  typeof value === "number" &&
                  Number.isFinite(value);
          return { name: key, configured, supported };
        },
      );
      const missing = ["username", "password"].filter(
        (key) => !fields.some((f) => f.name === key && f.configured),
      );
      const configured = missing.length === 0;
      return {
        name,
        configured,
        fields,
        missing,
        otp,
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
    profiles: load(path).profiles.map(({ name, configured, fields }) => ({
      name,
      configured,
      fields,
    })),
  };
}
export async function profileSecrets(
  name: string,
): Promise<Record<string, string>> {
  const account = load().profiles.find((p) => p.name === name);
  if (!account?.configured)
    throw Error(
      account
        ? `Selected credential profile ${account.name} needs nonblank string fields: ${account.missing.join(", ")}. Update credentials.yaml or select a configured profile from credentials_list. Never send values in chat.`
        : "Selected credential profile not found. Check credentials_list and select a configured profile by name.",
    );
  const prefix = "QA_" + name.toUpperCase().replaceAll("-", "_");
  return {
    ...(account.otp ? { QA_OTP: account.otp } : {}),
    QA_USERNAME: account.username,
    QA_PASSWORD: account.password,
    [prefix + "_USERNAME"]: account.username,
    [prefix + "_PASSWORD"]: account.password,
  };
}

// Review runs outside an agent job and must protect every mounted account.
export function reviewSecrets(): string[] {
  return load()
    .profiles.flatMap((p) => [p.username, p.password, p.otp])
    .filter((v): v is string => typeof v === "string" && v.length > 0);
}
