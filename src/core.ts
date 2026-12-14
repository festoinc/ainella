import { ActionError } from "./issues.ts";
import { activityProgress } from "./progress.ts";
import { authentication } from "./authentication.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { Project } from "ts-morph";
import { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  lstatSync,
} from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { randomUUID, createHash } from "node:crypto";
export const env = process.env,
  data = resolve(env.DATA_DIR || ".local"),
  root = resolve(env.WORKSPACE || ".local/workspace", "repo");
export const repoMode = z
  .enum(["local", "remote"])
  .default("remote")
  .parse(env.REPO);
function requireRemote() {
  if (repoMode === "local")
    throw Error("Remote operations are disabled with REPO=local");
}
mkdirSync(data, { recursive: true });
mkdirSync(dirname(root), { recursive: true });
export const db = new DatabaseSync(data + "/ainella.db");
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS state(k TEXT PRIMARY KEY,v TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS scenarios USING fts5(id,path,body);
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,job TEXT,time TEXT DEFAULT CURRENT_TIMESTAMP,message TEXT);`);
export function get(k: string, f: any = null) {
  const row = db.prepare("select v from state where k=?").get(k);
  return row ? JSON.parse(String(row.v)) : f;
}
export function put(k: string, v: any) {
  db.prepare("insert or replace into state values(?,?)").run(
    k,
    JSON.stringify(v),
  );
}
export function list(prefix: string) {
  return db
    .prepare("select v from state where k like ? order by rowid desc")
    .all(prefix + "%")
    .map((r) => JSON.parse(String(r.v)));
}
export const profileContext = new AsyncLocalStorage<Record<string, string>>();
export function clean(s: string) {
  for (const v of Object.values(profileContext.getStore() || {}))
    if (v) s = s.replaceAll(v, "[redacted]");
  for (const [k, v] of Object.entries(env))
    if (v && /TOKEN|PASSWORD|SECRET|API_KEY|^QA_/.test(k))
      s = s.replaceAll(v, "[redacted]");
  // Known values above are the real leak guard. The generic scan stays limited
  // to header material: matching any `password=…` also redacts test code such as
  // an invented wrong-password constant, which then cannot be written at all.
  return s.replace(
    /(authorization|cookie)[:=]\s*[^\n]+/gi,
    "$1=[redacted]",
  );
}
if (
  !db
    .prepare("pragma table_info(events)")
    .all()
    .some((col) => col.name === "detail")
)
  db.exec("alter table events add column detail TEXT");
db.exec("create index if not exists events_by_job on events(job,seq)");
export function log(
  id: string,
  message: string,
  detail: Record<string, unknown> = {},
) {
  db.prepare("insert into events(job,message,detail) values(?,?,?)").run(
    id,
    clean(message).slice(0, 2000),
    JSON.stringify(detail, (_, v) => (typeof v === "string" ? clean(v) : v)),
  );
  activityProgress(id, detail);
}
export function activity(id: string) {
  return db
    .prepare("select * from events where job=? order by seq")
    .all(id)
    .map((row) => ({
      ...row,
      message: String(row.message),
      detail: JSON.parse(String(row.detail || "{}")),
    }));
}
export function file(p: string) {
  const f = resolve(root, p);
  if (
    p.includes("..") ||
    !f.startsWith(root + "/") ||
    /(^|\/)credentials\.ya?ml$/i.test(p) ||
    /(^|\/)\.(git(?:\/|$)|env|npmrc)|node_modules|storageState|\.pem/i.test(p)
  )
    throw Error("Restricted path");
  for (let x = f; x !== root; x = dirname(x)) {
    try {
      if (lstatSync(x).isSymbolicLink()) throw Error("Symlink");
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return f;
}
export const read = (p: string) => readFileSync(file(p), "utf8");
export function write(p: string, s: string) {
  if (clean(s) !== s) throw Error("Potential secret");
  const f = file(p);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, s);
}
export async function run(
  cmd: string,
  args: string[],
  signal?: AbortSignal,
  cwd = root,
  extra: any = {},
) {
  try {
    const r = await promisify(execFile)(cmd, args, {
      cwd,
      signal,
      timeout: 300000,
      maxBuffer: 8000000,
      env: {
        PATH: env.PATH,
        HOME: data,
        CI: "true",
        PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH,
        ...extra,
      },
    });
    return clean(r.stdout.trim());
  } catch (e: any) {
    throw Error(clean(e.message + " " + e.stdout).slice(-4000));
  }
}
export const git = (...args: string[]) =>
  run("git", ["-c", "core.hooksPath=/dev/null", ...args]);
async function remote(args: string[], cwd = root) {
  requireRemote();
  const auth = env.GIT_TOKEN
    ? "Authorization: Basic " +
      Buffer.from("x-access-token:" + env.GIT_TOKEN).toString("base64")
    : "";
  return run(
    "git",
    ["-c", "core.hooksPath=/dev/null", ...args],
    undefined,
    cwd,
    {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: auth,
    },
  );
}
export async function status() {
  if (!existsSync(root + "/.git")) return null;
  return {
    mode: repoMode,
    branch: await git("branch", "--show-current"),
    head: await git("rev-parse", "HEAD").catch(() => null),
    changes: await git("status", "--short"),
    local: await git(
      "log",
      "--oneline",
      "--branches",
      "--not",
      "--remotes",
    ).catch(() => ""),
  };
}
export async function branch() {
  const s = await status();
  if (!s) throw Error("Setup repository first");
  if (s.changes) throw new ActionError("PENDING_CHANGES");
  await git("switch", "-c", "ainella/" + randomUUID());
}
export async function commit(selected?: string[], signal?: AbortSignal) {
  if (get("pending") && !selected) throw new ActionError("PENDING_CHANGES");
  if (!(await status())?.changes) return status();
  const paths: string[] = selected ?? get("files", []);
  if (!paths.length) throw Error("No managed files");
  signal?.throwIfAborted();
  await git("add", "--", ...paths);
  try {
    const diff = await git("diff", "--cached", "--", ...paths);
    if (diff.includes("[redacted]")) throw Error("Review potential secret");
    signal?.throwIfAborted();
    const owner = get("pending");
    if (owner) {
      const state = await status();
      if (
        state?.branch !== owner.branch ||
        state?.head !== owner.head ||
        owner.changes.some(
          (x: { path: string; hash: string }) =>
            createHash("sha256").update(read(x.path)).digest("hex") !== x.hash,
        )
      )
        throw Error("Pending checkout changed before commit");
    }
    signal?.throwIfAborted();
    await git(
      "-c",
      "user.name=" + (env.GIT_AUTHOR_NAME || "Ainella"),
      "-c",
      "user.email=" + (env.GIT_AUTHOR_EMAIL || "qa@ainella.local"),
      "commit",
      "--only",
      "-m",
      "test: " + get("objective", "update QA project").slice(0, 100),
      "--",
      ...paths,
    );
  } catch (error) {
    // Job paths were unstaged before this operation. Preserve the working files.
    if (get("pending")) await git("restore", "--staged", "--", ...paths);
    throw error;
  }
  put("pending", null);
  put("files", []);
  return status();
}
export async function initializeWorkspace() {
  const existing = await status();
  if (existing) {
    const hasOrigin = (await git("remote")).split("\n").includes("origin");
    if (hasOrigin !== (repoMode === "remote"))
      throw Error(
        "REPO does not match the existing checkout. Use separate data and workspace volumes.",
      );
  }
  if (repoMode === "local") await setup();
}
export async function setup(url?: string, base?: string) {
  if (repoMode === "local") {
    if (url || base) throw Error("Local mode accepts no remote URL or base");
    if (await status()) return index();
    if (existsSync(root) && readdirSync(root).length)
      throw Error("Workspace is not empty");
    await run("git", ["init", "-b", "main", root], undefined, dirname(root));
  } else {
    if (!url) throw Error("Provide an HTTPS repository URL");

    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || u.search)
      throw Error("Use HTTPS without embedded credentials");
    if (await status()) throw Error("Already connected");
    await remote(
      ["clone", ...(base ? ["-b", base] : []), "--", url, root],
      dirname(root),
    );
    put("base", (await status())!.branch);
    put("url", url);
  }
  if (!(await status())!.head) {
    if (repoMode === "remote") {
      put("emptyBase", true);
      await branch();
    }
    const files: Record<string, string> = {
      "package.json": JSON.stringify({
        private: true,
        scripts: { test: "playwright test" },
        devDependencies: {
          "@playwright/test": "^1.60.0",
          typescript: "^5.9.0",
          "@types/node": "^24.0.0",
        },
      }),
      // A full authentication flow over a slow third-party-heavy page can exceed
      // Playwright's 30s default before the test is even wrong; the budget belongs
      // to the repository, not to every generated spec.
      "playwright.config.ts":
        "import {defineConfig} from '@playwright/test'\nconst baseURL=process.env.BASE_URL\nif(!baseURL)throw new Error('BASE_URL is required')\nexport default defineConfig({testDir:'tests',timeout:120000,expect:{timeout:15000},use:{baseURL,trace:'retain-on-failure'}})",
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"module":"NodeNext","target":"ES2022","skipLibCheck":true}}',
      "fixtures/test.ts": "export {test, expect} from '@playwright/test'",
      ".gitignore": "node_modules/\ntest-results/\nplaywright-report/\n.env\n",
      ".ainella/README.md":
        "Store YAML scenarios under scenarios/ and Playwright specs under tests/ui or tests/api.",
    };
    for (const [p, s] of Object.entries(files)) write(p, s);
    put("files", Object.keys(files));
    if (auto()) await commit();
  }
  return index();
}
export const auto = () => get("auto", env.AINELLA_AUTO_COMMIT !== "false");
export async function sync() {
  requireRemote();
  if (!get("url")) throw Error("Set up repository first");
  if ((await git("remote", "get-url", "origin")) !== get("url"))
    throw Error("Origin changed");

  if ((await status())?.changes) throw new ActionError("PENDING_CHANGES");
  await remote(["fetch", "origin"]);
  const ref = "refs/remotes/origin/" + get("base");
  if (await git("for-each-ref", "--format=%(refname)", ref)) {
    await git("merge", "--ff-only", ref);
    put("emptyBase", false);
  } else if (!get("emptyBase")) throw Error("Remote base branch missing");

  return index();
}
export async function push(confirm?: string) {
  requireRemote();
  const s = await status();
  if (
    !s?.head ||
    s.changes ||
    !s.branch.startsWith("ainella/") ||
    (await git("remote", "get-url", "--push", "origin")) !== get("url")
  )
    throw Error("Expected clean task branch and original remote");
  const key = JSON.stringify([s, get("url")]),
    preview = get("preview", {});
  if (!confirm) {
    const token = randomUUID();
    put("preview", { token, key, expires: Date.now() + 300000 });
    return { ...s, url: get("url"), token };
  }
  if (
    preview.token !== confirm ||
    preview.key !== key ||
    preview.expires < Date.now()
  )
    throw Error("Preview expired or changed");
  put("preview", {});
  await remote(["push", "origin", s.head + ":refs/heads/" + s.branch]);
  return status();
}
export const scenario = z
  .object({
    id: z.string().regex(/^[\w-]+$/),
    title: z.string(),
    displayTitle: z.string().optional(),
    userSummary: z.string().optional(),
    prerequisites: z.array(z.string()).optional(),
    feature: z.string(),
    mode: z.enum(["manual", "evaluation", "automated"]),
    surface: z.enum(["ui", "api", "hybrid"]),
    steps: z
      .array(
        z
          .object({
            action: z.string(),
            displayAction: z.string().optional(),
            displayExpected: z.string().optional(),
            expected: z.string().trim().min(1).optional(),
            expectedPath: z
              .string()
              .regex(/^\/[\w./-]*$/)
              .optional(),
            noRequestPath: z
              .string()
              .regex(/^\/[\w./-]+$/)
              .optional(),
          })
          .refine(
            (step) =>
              !!step.expected || (!step.expectedPath && !step.noRequestPath),
            "Path checks require expected text",
          ),
      )
      .min(1),
    authentication: authentication.optional(),
    proposedImplementationFile: z
      .string()
      .regex(/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.spec\.ts$/)
      .optional(),
    implementation: z.object({ file: z.string() }).passthrough().optional(),
    evaluation: z
      .object({
        passingScore: z.number().min(0).max(100),
        criteria: z
          .array(
            z.object({
              name: z.string(),
              weight: z.number().positive(),
              description: z.string(),
            }),
          )
          .min(1),
      })
      .optional(),
  })
  .passthrough()
  .refine((s) => s.mode !== "evaluation" || s.evaluation);
export function score(s: any, values: number[]) {
  const { criteria, passingScore } = s.evaluation;
  if (
    values.length !== criteria.length ||
    values.some((v) => !Number.isFinite(v) || v < 0 || v > 100)
  )
    throw Error("Invalid scores");
  const total =
    criteria.reduce(
      (n: number, c: any, i: number) => n + c.weight * values[i],
      0,
    ) / criteria.reduce((n: number, c: any) => n + c.weight, 0);
  return { total, result: total >= passingScore ? "passed" : "failed" };
}
export async function index() {
  const paths = (
    await git("ls-files", "--cached", "--others", "--exclude-standard")
  )
    .split("\n")
    .filter((p) => p && existsSync(resolve(root, p)));
  const rows = paths
    .filter((p) => /^\.ainella\/scenarios\/.*\.ya?ml$/.test(p))
    .map((path) => ({ ...scenario.parse(parse(read(path))), path }));
  if (new Set(rows.map((r) => r.id)).size !== rows.length)
    throw Error("Duplicate scenario");
  db.exec("delete from scenarios");
  for (const r of rows)
    db.prepare("insert into scenarios values(?,?,?)").run(
      r.id,
      r.path,
      JSON.stringify(r),
    );
  const inventory = paths.filter((p) =>
    /\.ts$|package.json|\.ainella|README/.test(p),
  );
  put("inventory", inventory);
  const project = new Project({
    useInMemoryFileSystem: true,
    skipAddingFilesFromTsConfig: true,
  });
  const components = inventory
    .filter(
      (p) =>
        /fixture|page|factor|helper|client|util/i.test(p) && p.endsWith(".ts"),
    )
    .map((path) => {
      const source = project.createSourceFile(path, read(path));
      return {
        path,
        exports: [...source.getExportSymbols()].map((sym) => sym.getName()),
        methods: source
          .getClasses()
          .flatMap((c) => c.getMethods().map((m) => m.getName())),
      };
    });
  put("components", components);

  if (existsSync(root + "/.ainella/project.yaml"))
    put("project", parse(read(".ainella/project.yaml")));
  return { inventory, components, scenarios: rows.length };
}
export function search(q = "") {
  return db
    .prepare("select body from scenarios where instr(lower(body),lower(?))>0")
    .all(q)
    .map((r) => JSON.parse(String(r.body)));
}
