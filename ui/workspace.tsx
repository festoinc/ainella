import { Link } from "react-router-dom";
import {
  ArrowRight,
  ClipboardList,
  Folder,
  Eye,
  HardDrive,
  GitBranch,
  Activity,
  Layers,
} from "lucide-react";
import {
  type State,
  result,
  runs,
  name,
  stamp,
  human,
  readiness,
  taskName,
} from "./model.ts";
import { Title, Empty, Status, Details } from "./components/common.tsx";
import { Button } from "./components/ui/button.tsx";
import { Progress } from "./components/ui/progress.tsx";
export function Overview({ d }: { d: State }) {
  const tests = runs(d),
    latest = tests[0],
    issue = d.jobs.find(
      (j) => j.status === "waiting_for_input" && !j.output?.result,
    );
  const [headline, action, url] = issue
    ? ["A task needs your input", "Review activity", "/activity"]
    : latest
      ? [
          "Latest run · " + human(result(latest)),
          "Review result",
          "/runs/" + latest.id,
        ]
      : d.scenarios.length
        ? [
            "Your scenarios are ready to review",
            "Review scenarios",
            "/scenarios",
          ]
        : ["Start with a scenario", "Explore scenarios", "/scenarios"];
  return (
    <>
      <Title title="Overview" sub={d.project?.name} />
      <div className="hero between">
        <div>
          <h2>{headline}</h2>
          <Button variant="secondary" asChild>
            <Link to={url}>
              {action}
              <ArrowRight />
            </Link>
          </Button>
        </div>
        <ClipboardList />
      </div>
      <div className="stats">
        {[
          ["Saved scenarios", d.scenarios.length, "scenarios"],
          ["Test runs", tests.length, "runs"],
          [
            "Passed runs",
            tests.filter((j) => result(j) === "passed").length,
            "runs",
          ],
          [
            "Coverage gaps",
            d.gaps.length + d.missingFeatures.length,
            "coverage",
          ],
        ].map(([label, count, path]) => (
          <Link className="card" key={label} to={"/" + path}>
            {label}
            <b>{count}</b>
          </Link>
        ))}
      </div>
      <div className="card">
        <h2>Recent activity</h2>
        {!d.jobs.length && <p>No tasks yet.</p>}
        {d.jobs.slice(0, 8).map((j) => (
          <Link
            className="row"
            key={j.id}
            to={
              j.tool === "test_run" ? "/runs/" + j.id : "/activity?task=" + j.id
            }
          >
            <Activity />
            <div className="grow">
              <h3>{taskName(j)}</h3>
              <p>{stamp(j)}</p>
            </div>
            <Status value={result(j)} />
          </Link>
        ))}
      </div>
    </>
  );
}
export function Coverage({ d }: { d: State }) {
  const covered = new Set(d.scenarios.map((s) => s.feature)),
    total = covered.size + d.missingFeatures.length,
    percent = total ? Math.round((100 * covered.size) / total) : 0;
  return (
    <>
      <Title
        title="Coverage"
        sub="See which features have scenarios and which still need one."
      />
      {total ? (
        <>
          <section className="card">
            <div className="between">
              <h2>
                Features with scenarios · {covered.size} of {total}
              </h2>
              <strong>{percent}%</strong>
            </div>
            <Progress
              className="my-4 h-3"
              aria-label="Features with scenarios"
              value={percent}
            />
            <p>Scenarios missing automation · {d.gaps.length}</p>
          </section>
          <section className="card">
            <h2>Features</h2>
            {d.scenarios.map((s) => (
              <Link className="row" key={s.id} to={"/scenarios/" + s.id}>
                <Layers />
                <div className="grow">
                  <h3>{human(s.feature)}</h3>
                  <p>{name(s)}</p>
                </div>
                <span className="text-sm">{readiness(d, s)}</span>
                <ArrowRight />
              </Link>
            ))}
            {d.missingFeatures.map((f) => (
              <div className="row" key={f}>
                <Layers />
                <h3 className="grow">{human(f)}</h3>
                <Status value="no_scenario" />
              </div>
            ))}
          </section>
        </>
      ) : (
        <Empty title="No features yet">
          <p>
            Define features in the project or save a scenario to see coverage.
          </p>
        </Empty>
      )}
    </>
  );
}
export function Project({ d }: { d: State }) {
  return (
    <>
      <Title title="Project" sub="Workspace details and connections." />
      <div className="card">
        <h2>Workspace</h2>
        <div className="row">
          <Folder />
          <div>
            <h3>{d.project?.name || "Unnamed project"}</h3>
            {typeof d.project?.description === "string" && (
              <p>{d.project.description}</p>
            )}
          </div>
        </div>
        <div className="row">
          <Eye />
          Read-only access
        </div>
        <Details
          data={{ project: d.project, networkPolicies: d.networkPolicies }}
        />
      </div>
      <div className="card">
        <h2>Test files</h2>
        <div className="row">
          <HardDrive />
          {!d.repository
            ? "No repository"
            : (d.repository.mode || d.repoMode) === "local"
              ? "Local repository"
              : "Remote repository"}
        </div>
        {d.repository?.branch && (
          <div className="row">
            <GitBranch />
            {d.repository.branch}
          </div>
        )}
        <p>Automatic commits are {d.autoCommit ? "enabled" : "disabled"}.</p>
        <Details
          data={{ repository: d.repository, autoCommit: d.autoCommit }}
        />
      </div>
    </>
  );
}
