import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { parse } from "yaml";
import * as c from "./core.ts";
import { planningPath } from "./actions.ts";

type Change = {
  path: string;
  kind: "created" | "modified";
  hash: string;
  scenarioId?: string;
};
type Pending = {
  id: string;
  branch: string;
  head: string | null;
  changes: Change[];
  verified: boolean;
  ready: boolean;
};
export const pending = (): Pending | null => c.get("pending");
const digest = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
function raw(...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: c.root,
    env: { PATH: c.env.PATH, HOME: c.data, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    maxBuffer: 8000000,
  });
}
function dirty() {
  return raw("status", "--porcelain=v1", "-z", "--no-renames", "-uall")
    .split("\0")
    .filter(Boolean)
    .map((row) => ({ path: row.slice(3), state: row.slice(0, 2) }));
}
function check(p: Pending) {
  if (
    raw("branch", "--show-current").trim() !== p.branch ||
    raw("log", "-1", "--format=%H").trim() !== p.head
  )
    throw Error(
      "Branch or HEAD changed. Restore the original checkout before recovery.",
    );
  const entries = dirty();
  for (const x of p.changes) {
    const entry = entries.find((e) => e.path === x.path);
    if (
      !entry ||
      !["??", " M"].includes(entry.state) ||
      !existsSync(c.file(x.path)) ||
      digest(c.read(x.path)) !== x.hash
    )
      throw Error(
        "Pending file changed or staged outside the job: " +
          x.path +
          ". Restore the reviewed version before recovery.",
      );
  }
  return entries;
}
export function recordWrite(
  id: string,
  path: string,
  content: string,
  scenarioId?: string,
) {
  let p = pending();
  if (p && p.id !== id) throw Error("Review pending job " + p.id);
  const old = p?.changes.find((x) => x.path === path);
  const entries = p ? check(p) : dirty();
  const ignored =
    !old &&
    spawnSync("git", ["check-ignore", "-q", "--", path], {
      cwd: c.root,
      env: { PATH: c.env.PATH, HOME: c.data },
    }).status !== 1;
  if (!old && (entries.some((e) => e.path === path) || ignored))
    throw Error(
      "Cannot overwrite a pre-existing change or ignored file: " + path,
    );
  p ??= {
    id,
    branch: raw("branch", "--show-current").trim(),
    head: raw("rev-parse", "HEAD").trim(),
    changes: [],
    verified: false,
    ready: false,
  };
  const kind = old?.kind ?? (existsSync(c.file(path)) ? "modified" : "created");
  c.write(path, content);
  p.changes = p.changes.filter((x) => x.path !== path);
  if (dirty().some((x) => x.path === path))
    p.changes.push({ path, kind, hash: digest(content), scenarioId });
  p.ready = p.verified = false;
  c.put("pending", p.changes.length ? p : null);
  c.put(
    "files",
    p.changes.map((x) => x.path),
  );
}
export function details(p: Pending) {
  return {
    branch: p.branch,
    verified: p.verified,
    savedIds: p.changes.flatMap((x) => (x.scenarioId ? [x.scenarioId] : [])),
    pendingPaths: p.changes.map((x) => x.path),
    files: p.changes.map(({ path, kind }) => ({ path, kind })),
  };
}
export function takeOver(previous: string, id: string) {
  const p = pending();
  if (!p || p.id !== previous) throw Error("Pending job ownership changed");
  check(p);
  c.put("pending", { ...p, id });
}
export async function finishWrites(
  id: string,
  verified: boolean,
  signal: AbortSignal,
) {
  const p = pending();
  if (!p) return;
  if (p.id !== id) throw Error("Wrong job owner");
  check(p);
  signal.throwIfAborted();
  c.put("pending", { ...p, verified, ready: true });
  c.put("writes:" + id, details({ ...p, verified }));
  if (c.auto()) await commitPending(id, signal);
}
export async function commitPending(
  id: string,
  signal: AbortSignal,
  reviewed = false,
) {
  const p = pending();
  if (!p || p.id !== id || (!p.ready && !reviewed))
    throw Error("Review the pending job first");
  check(p);
  if (!p.verified && !scenarioOnly(p))
    throw Error("Resume and verify the pending test before committing");
  signal.throwIfAborted();
  return c.commit(
    p.changes.map((x) => x.path),
    signal,
  );
}
function scenarioOnly(p: Pending) {
  return p.changes.every((x) => {
    if (!planningPath.safeParse(x.path).success) return false;
    const s = c.scenario.parse(parse(c.read(x.path)));
    return s.id === x.scenarioId && !s.implementation;
  });
}
function preview(path: string) {
  try {
    const f = c.file(path);
    const stat = lstatSync(f);
    if (
      !stat.isFile() ||
      stat.size > 64000 ||
      !/\.(yaml|yml|md|ts|json)$/.test(path)
    )
      return { path, omitted: true };
    const text = c.read(path);
    if (text.includes("\0") || c.clean(text) !== text)
      return { path, omitted: true };
    return { path, content: text, omitted: false };
  } catch {
    return { path, omitted: true };
  }
}
export function review(id?: string) {
  const p = pending();
  if (id && p?.id !== id) throw Error("No pending changes for this job");
  const entries = id && p ? check(p) : dirty();
  const managed: string[] = p?.changes.map((x) => x.path) ?? c.get("files", []);
  const untracked = entries.filter((e) => e.state === "??").map((e) => e.path);
  const paths = managed.filter((path) => entries.some((e) => e.path === path));
  const previews = paths.map(preview);
  const head = raw("rev-parse", "--revs-only", "HEAD").trim();
  const tracked = entries
    .filter((e) => e.state !== "??")
    .map((e) => e.path)
    .filter((path) => {
      try {
        const f = c.file(path);
        return !existsSync(f) || !preview(path).omitted;
      } catch {
        return false;
      }
    });
  const diff = {
    working: tracked.length
      ? c.clean(
          raw(
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            ...(head ? ["HEAD"] : ["--cached"]),
            "--",
            ...tracked,
          ),
        )
      : "",
    commits: head
      ? c.clean(raw("log", "--no-ext-diff", "-p", "HEAD", "--not", "--remotes"))
      : "",
    untracked,
    previews,
    commitPaths: paths,
  };
  if (!id || !p) return diff;
  const token = digest(
    JSON.stringify([
      p,
      c.auto(),
      head,
      entries,
      raw("ls-files", "-s", "-z"),
      entries.map((e) => {
        try {
          const stat = lstatSync(c.file(e.path), { bigint: true });
          return [
            String(stat.size),
            String(stat.mtimeNs),
            String(stat.ctimeNs),
          ];
        } catch {
          return null;
        }
      }),
    ]),
  );
  const call = (action: string) => ({
    tool: "job_recover",
    arguments: { id, action, confirm: token },
  });
  return {
    ...diff,
    ...details(p),
    shouldPoll: false,
    autoCommit: c.auto(),
    decision: "Review these changes before choosing an action.",
    actions: [
      call("resume"),
      ...(scenarioOnly(p) && previews.every((x) => !x.omitted)
        ? [call("commit")]
        : []),
    ],
  };
}
