import { Activity } from "./activity.tsx";
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
function displayMode(mode: string) {
  return mode === "local" ? "Local repository" : "Remote repository";
}
function App() {
  const [token, T] = useState(""),
    [data, D] = useState<any>(),
    [tab, P] = useState("Overview"),
    [q, Q] = useState(""),
    [error, E] = useState(""),
    [image, I] = useState("");
  const load = (path: string) =>
    fetch("/api/v1/" + path, { headers: { Authorization: "Bearer " + token } });
  useEffect(() => {
    if (!token) return;
    async function refresh() {
      try {
        const r = await load("state");
        if (!r.ok) throw Error("Check access token");
        D(await r.json());
        E("");
      } catch (e) {
        E(String(e));
      }
    }
    refresh();
    const t = setInterval(refresh, 3500);
    return () => clearInterval(t);
  }, [token]);
  if (!data)
    return (
      <main>
        <strong>◈ Ainella</strong>
        <h1>QA workspace</h1>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            T(String(new FormData(e.currentTarget).get("token")));
          }}
        >
          <input placeholder="Access token" name="token" type="password" />
          <button>Connect</button>
        </form>
        {error}
      </main>
    );
  const {
    jobs,
    scenarios,
    events,
    repository,
    project,
    gaps,
    missingFeatures,
  } = data;
  const runs = jobs.filter((j: any) => j.tool === "test_run");
  const rows: any = (
    {
      Overview: jobs.slice(0, 8),
      Scenarios: scenarios,
      Runs: runs,
      Activity: [],
      Coverage: [
        ...missingFeatures.map((feature: string) => ({
          feature,
          status: "Missing scenarios",
        })),
        ...scenarios.map((s: any) => ({
          feature: s.feature,
          title: s.title,
          status: gaps.includes(s.id) ? "Missing implementation" : s.mode,
        })),
      ],
      Project: [
        {
          title: "Project configuration",
          project,
          autoCommit: data.autoCommit,
        },
        { title: "Repository", repository },
      ],
    } as any
  )[tab];
  return (
    <main>
      <header>
        <strong>◈ Ainella</strong>
        <small>● {error || "Read only"}</small>
      </header>
      <nav>
        {[
          "Overview",
          "Scenarios",
          "Runs",
          "Coverage",
          "Activity",
          "Project",
        ].map((t) => (
          <button
            key={t}
            aria-current={tab === t}
            onClick={() => {
              P(t);
              Q("");
              I("");
            }}
          >
            {t}
          </button>
        ))}
      </nav>
      <p>
        {project?.name || "Workspace"} /{" "}
        {repository
          ? displayMode(repository.mode || data.repoMode)
          : "No repository"}
      </p>
      <h1>{tab}</h1>
      {tab === "Overview" && (
        <section>
          {Object.entries({
            Scenarios: scenarios.length,
            "Test runs": runs.length,
            Passed: runs.filter((j: any) => j.output?.result === "passed")
              .length,
            "Coverage gaps": gaps.length + missingFeatures.length,
          }).map(([k, v]) => (
            <article key={k}>
              {k}
              <b>{v}</b>
            </article>
          ))}
        </section>
      )}
      {tab === "Activity" ? (
        <Activity jobs={jobs} load={load} revision={events[0]?.seq || 0} />
      ) : (
        <>
          <input
            placeholder="Search records…"
            value={q}
            onChange={(e) => Q(e.target.value)}
          />
          {rows.length === 0 && (
            <p>No records yet. Connect through MCP to begin.</p>
          )}
          {rows
            .filter((r: any) =>
              JSON.stringify(r).toLowerCase().includes(q.toLowerCase()),
            )
            .map((r: any, i: number) => (
              <details key={r.seq || r.id || i}>
                <summary>
                  {r.title || r.tool || r.message || r.feature}
                  <small>
                    {r.output?.result || r.status || r.mode || r.time}
                  </small>
                </summary>
                <pre>{JSON.stringify(r, null, 2)}</pre>
                {r.tool && (
                  <button
                    onClick={async () => {
                      const res = await load(r.id + ".png");
                      I(
                        res.ok ? URL.createObjectURL(await res.blob()) : "none",
                      );
                    }}
                  >
                    View latest screenshot
                  </button>
                )}
              </details>
            ))}
        </>
      )}
      {image && (
        <dialog open>
          <button onClick={() => I("")}>Close</button>
          {image === "none" ? "No screenshot" : <img src={image} />}
        </dialog>
      )}
    </main>
  );
}
createRoot(document.querySelector("#root")!).render(<App />);
