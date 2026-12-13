import { Link, useParams } from "react-router-dom";
import { lazy, Suspense } from "react";
import { ArrowLeft, ChevronRight, CirclePlay } from "lucide-react";
import {
  name,
  runSummary,
  findScenario,
  plain,
  result,
  runs,
  stamp,
  human,
  type Job,
  type State,
  type Load,
} from "./model.ts";
import { Title, Empty, Status, Details } from "./components/common.tsx";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "./components/ui/tabs.tsx";
import { Task } from "./activity.tsx";
const HistoryChart = lazy(() => import("./history-chart.tsx"));
export function runName(d: State, j: Job) {
  const s = findScenario(d, j);
  return s ? name(s) : human(j.args?.id || "Test run");
}
export function RunList({ jobs, d }: { jobs: Job[]; d: State }) {
  return jobs.length ? (
    <div className="card">
      {jobs.map((j) => (
        <Link className="row" key={j.id} to={"/runs/" + j.id}>
          <CirclePlay />
          <div className="grow">
            <h3>{runName(d, j)}</h3>
            <p>{stamp(j)}</p>
          </div>
          <Status value={result(j)} />
          <ChevronRight />
        </Link>
      ))}
    </div>
  ) : (
    <Empty title="No test runs yet">
      <p>
        After a test runs, you’ll see its result and any available evidence
        here.
      </p>
      <Link to="/scenarios">Review scenarios →</Link>
    </Empty>
  );
}
export function Runs({ d }: { d: State }) {
  const jobs = runs(d);
  return (
    <>
      <Title
        title="Runs"
        sub="See what happened when each scenario was tested."
      />
      {jobs.length > 1 && (
        <Suspense>
          <HistoryChart jobs={jobs} />
        </Suspense>
      )}
      <RunList jobs={jobs} d={d} />
    </>
  );
}
export function RunPage({ d, load }: { d: State; load: Load }) {
  const { id } = useParams(),
    j = runs(d).find((x) => x.id === id);
  if (!j)
    return (
      <Empty title="Run unavailable">
        <Link to="/runs">All runs</Link>
      </Empty>
    );
  const s = findScenario(d, j),
    output = j.output,
    message = runSummary(j);
  const evidence = Array.isArray(output?.evidence) ? output.evidence : [];
  return (
    <>
      <Link className="back" to="/runs">
        <ArrowLeft />
        Runs
      </Link>
      <Title
        title={runName(d, j)}
        sub={stamp(j)}
        right={<Status value={result(j)} />}
      />
      <Tabs defaultValue="result" key={id}>
        <TabsList variant="line">
          <TabsTrigger value="result">Test result</TabsTrigger>
          <TabsTrigger value="evidence">Evidence</TabsTrigger>
          <TabsTrigger value="logs">Technical logs</TabsTrigger>
        </TabsList>
        <TabsContent value="result">
          <section className="card">
            <h2>What happened</h2>
            {message ? (
              <p>{message}</p>
            ) : (
              <p>Run status · {human(result(j))}</p>
            )}
            {output?.total != null && <h3>Score · {output.total}/100</h3>}
            {evidence.length ? (
              evidence.map((e, i) => (
                <div className="row" key={i}>
                  <div>
                    <h3>Step {e.step}</h3>
                    <p>{e.quote}</p>
                  </div>
                </div>
              ))
            ) : (
              <p>No individual step results were reported.</p>
            )}
            <Details data={j} />
          </section>
          {s ? (
            <section className="card">
              <h2>Current scenario</h2>
              {s.steps.map((x, i) => (
                <div className="row" key={i}>
                  <div>
                    <h3>
                      {i + 1}. {x.displayAction || plain(x.action)}
                    </h3>
                    {x.expected && (
                      <p>{x.displayExpected || plain(x.expected)}</p>
                    )}
                  </div>
                </div>
              ))}
              <Link to={"/scenarios/" + s.id}>View scenario →</Link>
            </section>
          ) : (
            <p>The original scenario is unavailable.</p>
          )}
        </TabsContent>
        {["evidence", "logs"].map((t) => (
          <TabsContent key={t} value={t}>
            <div className="activity">
              <Task
                job={j}
                revision={d.events[0]?.seq || 0}
                load={load}
                fixedTab={t === "logs" ? "Technical logs" : "Artifacts"}
              />
            </div>
          </TabsContent>
        ))}
      </Tabs>
    </>
  );
}
