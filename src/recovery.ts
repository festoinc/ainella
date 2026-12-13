import { reviewSecrets } from "./credentials.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { unlinkSync } from "node:fs";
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
  tried?: string[];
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
// Verification attempts survive a resume so the same code is never re-run
// blindly; a repair must change the implementation first.
export function attempted(id: string, fingerprint: string) {
  const p = pending();
  return !!p && p.id === id && (p.tried ?? []).includes(fingerprint);
}
export function recordAttempt(id: string, fingerprint: string) {
  const p = pending();
  if (!p || p.id !== id) return;
  c.put("pending", {
    ...p,
    tried: [...new Set([...(p.tried ?? []), fingerprint])],
  });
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
// Planning leaves scenario files uncommitted when its job fails. In auto mode
// settle them before the next change job so a failed plan cannot block the
// ordinary plan -> implement flow with PENDING_CHANGES.
export async function settleScenarios(signal: AbortSignal) {
  const p = pending();
  if (!p || !c.auto() || !scenarioOnly(p)) return false;
  check(p);
  signal.throwIfAborted();
  await commitPending(p.id, signal, true);
  return true;
}
// Revert one pending file: delete a created file, restore a modified one.
export function revertWrite(id: string, path: string) {
  const p = pending();
  if (!p || p.id !== id) throw Error("No pending changes for this job");
  check(p);
  const change = p.changes.find((x) => x.path === path);
  if (!change) return;
  if (change.kind === "created") unlinkSync(c.file(path));
  else raw("checkout", "HEAD", "--", path);
  p.changes = p.changes.filter((x) => x.path !== path);
  p.ready = p.verified = false;
  c.put("pending", p.changes.length ? p : null);
  c.put(
    "files",
    p.changes.map((x) => x.path),
  );
}
// A failed implementation can leave a pending set that no other job may touch and
// that cannot be committed unverified. Discarding returns the checkout to HEAD so
// the scenario can be planned or edited again; it is the escape hatch from the
// pending-changes lock.
export function discardPending(id: string, signal: AbortSignal) {
  const p = pending();
  if (!p || p.id !== id) throw Error("No pending changes for this job");
  check(p);
  signal.throwIfAborted();
  for (const change of p.changes) {
    if (change.kind === "created") unlinkSync(c.file(change.path));
    else
      raw("checkout", "HEAD", "--", change.path);
  }
  c.put("pending", null);
  c.put("files", []);
  c.put("writes:" + id, null);
  return details({ ...p, changes: [] });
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
const maxFile = 64000;
const maxReview = 256000;
const managedText =
  /^(?:\.ainella\/.+\.(?:ya?ml|md)|(?:tests|pages|fixtures|helpers)\/.+\.ts|playwright\.config\.ts|package(?:-lock)?\.json|tsconfig\.json|\.gitignore)$/i;
function eligible(path: string) {
  try {
    c.file(path);
    return (
      /(?:\.(?:ya?ml|md|ts|json)|^\.gitignore)$/i.test(path) &&
      !/(?:^|\/)(?:secrets?|tokens?|credentials?)[.\/]/i.test(path)
    );
  } catch {
    return false;
  }
}
// Assignment from code (process.env, a variable, a placeholder) is not a
// secret literal. Generated specs read credentials as process.env.QA_* and
// must remain reviewable, otherwise the fix or commit action is unreachable.
const runtimeValue =
  /^(?:process\.|env\.|import\b|require\s*\(|\$\{|\{\{|\.\.\.|(?:const|let|var)\b|[\w$]+\s*\(|await\b)/;
function sensitive(text: string) {
  if (c.clean(text) !== text) return true;
  if (/-----BEGIN [\w ]*PRIVATE KEY-----/.test(text)) return true;
  for (const match of text.matchAll(
    /\b([\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie))["']?\s*[:=]\s*(\S+)/gi,
  ))
    if (
      !runtimeValue.test(match[2]) &&
      !/\b(?:fake|wrong|invalid|dummy|sample|mock|test)[_-]?/i.test(match[1])
    )
      return true;
  return false;
}

function preview(path: string, remaining: number) {
  const omit = (reason: string) => ({ path, omitted: true, reason });
  try {
    if (!eligible(path)) return omit("restricted or unsupported path");
    const f = c.file(path);
    if (!existsSync(f)) return omit("deleted");
    const stat = lstatSync(f);
    if (!stat.isFile()) return omit("not a regular file");
    if (stat.size > maxFile) return omit("file too large");
    if (stat.size > remaining) return omit("preview limit reached");
    const content = c.read(path);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(content))
      return omit("binary or invalid text");
    if (sensitive(content)) return omit("potential secret");
    return { path, content, omitted: false };
  } catch {
    return omit("unavailable");
  }
}

// Inspect both sides of each patch. Deleted lines and older commits can
// contain credentials even when the file on disk is safe to preview.
function patches(args: string[]) {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: c.root,
    env: { PATH: c.env.PATH, HOME: c.data, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    maxBuffer: maxReview * 4,
  });
  if (result.error || result.status !== 0) return { text: "", omitted: true };
  let text = "",
    omitted = false,
    remaining = maxReview;
  for (const block of result.stdout.split(
    /(?=^diff --git |^commit [a-f0-9]{40,64}$)/m,
  )) {
    if (!block) continue;
    const path = block.match(/^diff --git a\/(.+) b\/\1$/m)?.[1];
    const size = Buffer.byteLength(block);
    if (
      (block.startsWith("diff --git ") && (!path || !eligible(path))) ||
      /^(?:Binary files |GIT binary patch|(?:new file|deleted file|old|new) mode (?:120000|160000)|index .* (?:120000|160000)$)/m.test(
        block,
      ) ||
      size > maxFile ||
      size > remaining ||
      sensitive(block)
    ) {
      omitted = true;
      continue;
    }
    remaining -= size;
    text += block;
  }
  return { text, omitted };
}

export function review(id?: string) {
  const secrets = Object.fromEntries(reviewSecrets().map((v, i) => [i, v]));
  return c.profileContext.run(
    { ...c.profileContext.getStore(), ...secrets },
    () => reviewChanges(id),
  );
}

function reviewChanges(id?: string) {
  const p = pending();
  if (id && p?.id !== id) throw Error("No pending changes for this job");
  const entries = id && p ? check(p) : dirty();
  const managed: string[] = p?.changes.map((x) => x.path) ?? c.get("files", []);
  const untracked = entries.filter((e) => e.state === "??").map((e) => e.path);
  const head = raw("rev-parse", "--revs-only", "HEAD").trim();
  const changed = new Set(
    head
      ? raw(
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "--name-only",
          "-z",
          "HEAD",
          "--",
        ).split("\0")
      : entries.map((e) => e.path),
  );
  for (const path of untracked) changed.add(path);
  const commitPaths = managed.filter((path) => changed.has(path));
  const candidates = new Set(commitPaths);
  for (const { path } of entries)
    if (managedText.test(path)) candidates.add(path);
  let remaining = maxReview;
  const previews = Array.from(candidates, (path) => {
    const item = preview(path, remaining);
    if ("content" in item) remaining -= Buffer.byteLength(item.content);
    return item;
  });
  const flags = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
  ];
  const working = patches([
    "diff",
    ...flags,
    ...(head ? ["HEAD"] : ["--cached"]),
    "--",
  ]);
  const staged = patches(["diff", ...flags, "--cached", "--"]);
  const commits = head
    ? patches([
        "log",
        ...flags,
        "--format=commit %H%n    %s",
        "-p",
        "HEAD",
        "--not",
        "--remotes",
        "--",
      ])
    : { text: "", omitted: false };
  const diff = {
    working: working.text,
    commits: commits.text,
    staged: staged.text,
    omitted: {
      working: working.omitted,
      commits: commits.omitted,
      staged: staged.omitted,
    },
    untracked,
    previews,
    commitPaths,
    entries,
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
      call("discard"),
      ...(scenarioOnly(p) &&
      previews.every((x) => !commitPaths.includes(x.path) || !x.omitted)
        ? [call("commit")]
        : []),
    ],
  };
}
