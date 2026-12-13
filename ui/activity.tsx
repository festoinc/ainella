import React, { useEffect, useState } from "react";
import "./activity.css";
import { taskName as title } from "./model.ts";
import { useSearchParams } from "react-router-dom";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
} from "./components/ui/dialog.tsx";
import { Details } from "./components/common.tsx";

type EventRow = {
  seq: number;
  time: string;
  message: string;
  detail: Record<string, any>;
};
type Load = (path: string) => Promise<Response>;
const display = (s: string) =>
  s.replaceAll("_", " ").replace(/^./, (x) => x.toUpperCase());
const status = (job: any) =>
  job.status === "completed" ? job.output?.result || "completed" : job.status;

const date = (s: string) =>
  new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z");
const clock = (s: string) => date(s).toLocaleTimeString([], { hour12: false });
const labels: Record<string, string> = {
  queued: "Queued for execution",
  running: "Task started",
  completed: "Task finished",
  waiting_for_input: "Waiting for input through MCP",
  failed: "Task failed",
  cancelled: "Task cancelled",
  interrupted: "Interrupted by restart",
  navigate: "Opening a page",
  click: "Clicking a page control",
  fill: "Filling a form field",
  api: "Sending an API request",
  verify: "Running Playwright",
  finish: "Preparing results",
  wait: "Requesting clarification",
};
export function readable(row: EventRow) {
  const m = row.message.trim();
  if (!m || /^(undefined|Tokens |AI request$)/.test(m)) return "";
  if (/Missing QA_|Credential profile unavailable/.test(m))
    return "Login credentials unavailable. Check credentials_list and supply a configured credentialProfile.";
  if (/Unknown action|Unsupported model action/.test(m))
    return "The model returned an unsupported action. Check the model configuration if this repeats.";
  if (/TimeoutError|Timeout \d+ms exceeded/.test(m)) {
    const ms = m.match(/(\d+)ms/)?.[1];
    return (
      (m.includes("goto") ? "Page navigation" : "Browser action") +
      " timed out" +
      (ms ? " after " + Number(ms) / 1000 + " seconds" : "") +
      ". Check the application and network connection."
    );
  }
  return (
    labels[m] ||
    m
      .replace(/^read /, "Reviewing ")
      .replace(/^write /, "Writing ")
      .split("\n")[0]
  );
}
function Preview({ shot, load }: { shot: string; load: Load }) {
  const [src, set] = useState("");

  useEffect(() => {
    let url = "",
      alive = true;
    set("");
    load(shot + ".png")
      .then((r) => {
        if (!r.ok) throw Error();
        return r.blob();
      })
      .then((b) => {
        if (alive) {
          url = URL.createObjectURL(b);
          set(url);
        }
      })
      .catch(() => {
        if (alive) set("error");
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [shot]);
  if (!src || src === "error")
    return <p>{src ? "Preview unavailable" : "Loading preview…"}</p>;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button className="preview">
          <img src={src} alt="Expand browser screenshot" />
        </button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-[92vw]" aria-describedby={undefined}>
        <DialogTitle>Browser screenshot</DialogTitle>
        <img
          className="max-h-[76vh] mx-auto"
          src={src}
          alt="Browser screenshot"
        />
      </DialogContent>
    </Dialog>
  );
}
export function Task({
  fixedTab,
  job,
  load,
  revision,
}: {
  fixedTab?: string;
  job: any;
  load: Load;
  revision: number;
}) {
  const [tab, setTab] = useState(fixedTab || "Timeline");
  const [data, set] = useState<{ events: EventRow[]; legacy: boolean }>();
  const [error, setError] = useState(false);
  const [selected, select] = useState("");
  useEffect(() => {
    let active = true;
    load("activity/" + job.id)
      .then((r) => {
        if (!r.ok) throw Error();
        return r.json();
      })
      .then((r) => {
        if (active) {
          set(r);
          setError(false);
        }
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [job.id, revision]);
  if (!data)
    return <p>{error ? "Could not load activity" : "Loading activity…"}</p>;
  const events = data.events;
  const usage = events.filter(
    (e) => e.detail.kind === "usage" || e.message.startsWith("Tokens "),
  );
  const timeline = events.filter(
    (e) => readable(e) && e.detail.kind !== "usage",
  );
  const shots = timeline.filter((e) => e.detail.shot);
  const latest = shots.at(-1);
  const shot = selected || latest?.detail.shot || (data.legacy ? job.id : "");
  const files = Array.from(
    new Set(
      events
        .filter((e) => e.detail.kind === "result" && e.detail.op === "write")
        .map((e) => e.detail.path),
    ),
  );
  const issue = (e: EventRow) =>
    e.detail.kind === "error" ||
    /Error:|^failed$|^interrupted$/.test(e.message);
  const issues = timeline.filter(issue).length;
  const live = ["queued", "running"].includes(job.status);
  const end = live
    ? Date.now()
    : date(job.endedAt || events.at(-1)?.time || job.time).getTime();
  const duration = Math.max(
    0,
    Math.floor((end - date(job.startedAt || job.time).getTime()) / 1000),
  );
  function sum(key: string) {
    const values = usage.map(
      (e) =>
        e.detail[key] ??
        (key === "totalTokens" && /^Tokens \d+$/.test(e.message)
          ? Number(e.message.slice(7))
          : undefined),
    );
    return values.length && values.every(Number.isFinite)
      ? values.reduce((x, y) => x + y, 0).toLocaleString()
      : null;
  }
  const info = usage.at(-1)?.detail ?? {};
  const result = job.output;
  const last = timeline.at(-1);
  const phase =
    job.status === "running" && last?.detail.kind === "retry"
      ? "retrying"
      : job.status === "running" &&
          ["test_planning", "coverage_analyze", "test_fix_update"].includes(
            job.tool,
          )
        ? "investigating"
        : status(job);
  const currentStep =
    last?.detail.kind === "result"
      ? "Reviewing the result of the last step"
      : last
        ? readable(last)
        : display(job.status);

  return (
    <div className="task">
      {!fixedTab && (
        <>
          <div className="taskhead">
            <span className={"pill " + phase}>{display(phase)}</span>
            <div className="eyebrow">
              {display(job.tool)} · {date(job.time).toLocaleString()}
            </div>
            <h2>{title(job)}</h2>
            {live && (
              <div className="currentStep" role="status">
                {currentStep}
              </div>
            )}
            <div className="metrics">
              <span>
                {Math.floor(duration / 60)}m {duration % 60}s
              </span>
              <span>
                {issues} {issues === 1 ? "issue" : "issues"}
              </span>
            </div>
          </div>
          <div className="subtabs">
            {["Timeline", "Artifacts", "Technical logs"].map((t) => (
              <button
                key={t}
                aria-current={tab === t}
                onClick={() => {
                  setTab(t);
                  select("");
                }}
              >
                {t}
              </button>
            ))}
          </div>
        </>
      )}
      {error && (
        <p role="alert">Refresh failed. Showing the last available events.</p>
      )}
      {tab === "Timeline" && (
        <div className="split">
          <div>
            {(job.error ||
              result?.question ||
              result?.error ||
              result?.summary) && (
              <div className="notice">
                {String(
                  job.error ||
                    result?.question ||
                    result?.error ||
                    result?.summary,
                ).slice(0, 600)}
              </div>
            )}
            <ol>
              {timeline.map((e, i) => {
                if (e.detail.kind === "network") {
                  const { summary, events, omitted } = e.detail.network;
                  return (
                    <li key={e.seq}>
                      <time>{clock(e.time)}</time>
                      <details>
                        <summary>{summary}</summary>
                        {events.map((event: any, index: number) => (
                          <div className="elapsed" key={index}>
                            Step {event.step} ·{" "}
                            {labels[event.action] || event.action} ·{" "}
                            {display(event.category)}
                            {event.method && (
                              <>
                                {" "}
                                · {event.method} {event.origin} ·{" "}
                                {event.decision} · {event.durationMs} ms
                              </>
                            )}
                            {event.status && <> · HTTP {event.status}</>}
                            {event.count > 1 && <> × {event.count}</>}
                          </div>
                        ))}
                        {omitted > 0 && (
                          <div className="elapsed">
                            {omitted} more events omitted
                          </div>
                        )}
                      </details>
                    </li>
                  );
                }
                const next = timeline[i + 1];
                if (e.detail.kind === "result" && e.detail.op !== "api")
                  return null;
                const failed = issue(e);
                return (
                  <li
                    className={
                      failed
                        ? "bad"
                        : next?.detail.kind === "result"
                          ? "done"
                          : ""
                    }
                    key={e.seq}
                  >
                    <time>{clock(e.time)}</time>
                    {readable(e)}
                    {next?.detail.kind === "result" && (
                      <div className="elapsed">
                        {next.detail.ms} ms{" "}
                        {next.detail.shot && (
                          <button
                            aria-pressed={selected === next.detail.shot}
                            onClick={() => select(next.detail.shot)}
                          >
                            View capture
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
          <aside>
            <h3>Browser preview</h3>
            {shot ? (
              <>
                <Preview shot={shot} load={load} />
                <div className="elapsed">
                  {selected ? (
                    <button onClick={() => select("")}>Return to latest</button>
                  ) : latest ? (
                    "Captured " + clock(latest.time)
                  ) : (
                    "Latest capture"
                  )}
                </div>
              </>
            ) : (
              <p>No browser captures yet.</p>
            )}
            <details>
              <summary>AI usage</summary>
              {usage.length ? (
                <dl>
                  {Object.entries({
                    Provider: info.provider,
                    Model: info.model || result?.model,
                    Requests: usage.length,
                    Input: sum("inputTokens"),
                    Output: sum("outputTokens"),
                    "Total tokens": sum("totalTokens"),
                  }).map(
                    ([k, v]) =>
                      v != null && (
                        <div key={k}>
                          <dt>{k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ),
                  )}
                </dl>
              ) : (
                <p>No usage reported.</p>
              )}
            </details>{" "}
          </aside>
        </div>
      )}
      {tab === "Artifacts" && (
        <div className="panel">
          {result?.commit && <p>Commit {result.commit}</p>}
          {files.map((file) => (
            <p key={file}>Saved {file}</p>
          ))}
          {result?.result && (
            <p>
              Result · {display(result.result)}{" "}
              {result.total != null && " · " + result.total + "/100"}
            </p>
          )}
          {result?.output && <pre>{String(result.output)}</pre>}
          {Array.isArray(result?.reasons) &&
            result.reasons.map((r: any, i: number) => (
              <p key={i}>{String(r)}</p>
            ))}
          {shot ? (
            <>
              <div className="metrics">
                {shots.map((e, i) => (
                  <button
                    key={e.seq}
                    aria-current={shot === e.detail.shot}
                    onClick={() => select(e.detail.shot)}
                  >
                    {i + 1} · {clock(e.time)}
                  </button>
                ))}
              </div>
              <Preview shot={shot} load={load} />
            </>
          ) : (
            <p>No browser captures for this task.</p>
          )}
        </div>
      )}
      {tab === "Technical logs" && (
        <div className="panel">
          <Details data={job} />
          <p>Job {job.id}</p>
          {events.map((e) => (
            <details key={e.seq}>
              <summary>
                {clock(e.time)} · {e.message}
              </summary>
              <pre>{JSON.stringify(e, null, 2)}</pre>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
export function Activity({
  jobs,
  load,
  revision,
}: {
  jobs: any[];
  load: Load;
  revision: number;
}) {
  const [params] = useSearchParams();
  const [filter, F] = useState("All tasks"),
    [query, Q] = useState(""),
    [id, S] = useState(params.get("task") || "");
  useEffect(() => {
    S(params.get("task") || "");
  }, [params]);
  const groups: Record<string, string[]> = {
    "All tasks": [],
    "In progress": ["running", "queued"],
    "Needs input": ["waiting_for_input"],
    Completed: ["completed", "passed"],
    Issues: [
      "failed",
      "blocked",
      "inconclusive",
      "interrupted",
      "cancelled",
      "partially_completed",
    ],
  };
  const matches = (j: any, g: string) =>
    !groups[g].length || groups[g].includes(status(j));
  const filtered = jobs.filter(
    (j) =>
      matches(j, filter) &&
      [title(j), j.args?.objective, display(j.tool), j.id, j.args?.id]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const current =
    filtered.find((j) => j.id === id) ||
    filtered.find((j) => status(j) === "running") ||
    filtered[0];
  return (
    <div className="activity">
      <div className="filters">
        {Object.keys(groups).map((g) => (
          <button key={g} aria-current={filter === g} onClick={() => F(g)}>
            {g} <em>{jobs.filter((j) => matches(j, g)).length}</em>
          </button>
        ))}
      </div>
      <div className="workspace">
        <div className="tasks">
          <input
            type="search"
            aria-label="Search tasks"
            placeholder="Search tasks…"
            value={query}
            onChange={(e) => Q(e.target.value)}
          />
          {filtered.map((j) => (
            <button
              key={j.id}
              aria-current={j === current}
              onClick={() => S(j.id)}
            >
              <div className="eyebrow">
                {display(j.tool)} · {clock(j.time)}
              </div>
              {title(j)}
              <div>
                <span className={"pill " + status(j)}>
                  {display(status(j))}
                </span>
              </div>
            </button>
          ))}
        </div>
        {current ? (
          <Task
            key={current.id}
            job={current}
            load={load}
            revision={revision}
          />
        ) : (
          <p>
            {jobs.length
              ? "No matching tasks."
              : "Run a task through MCP to see its activity."}
          </p>
        )}
      </div>
    </div>
  );
}
