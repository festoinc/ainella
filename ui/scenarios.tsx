import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowRight,
  ArrowLeft,
  Flag,
  Search,
  Layers,
  Monitor,
  Workflow,
  ListChecks,
  ChevronRight,
} from "lucide-react";
import {
  name,
  plain,
  result,
  historyFor,
  human,
  readiness,
  type State,
  type Scenario,
} from "./model.ts";
import { Title, Empty, Status } from "./components/common.tsx";
import { Button } from "./components/ui/button.tsx";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "./components/ui/tabs.tsx";
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetTitle,
  SheetDescription,
} from "./components/ui/sheet.tsx";
import { RunList } from "./runs.tsx";
function Steps({ s }: { s: Scenario }) {
  return (
    <>
      <h2>What the user does</h2>
      <ol className="steps">
        {s.steps.map((step, i) => (
          <li key={i}>
            <span>{i + 1}</span>
            <div>
              <h3>{step.displayAction || plain(step.action)}</h3>
              {(step.displayExpected || step.expected) && (
                <p>{step.displayExpected || plain(step.expected!)}</p>
              )}
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}
export function Library({ d }: { d: State }) {
  const [params, set] = useSearchParams(),
    q = params.get("q") || "",
    feature = params.get("feature") || "",
    status = params.get("status") || "";
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    set(next, { replace: true });
  }
  const items = d.scenarios.map((s) => ({
    s,
    last: result(historyFor(d, s)[0]),
  }));
  const filtered = items.filter(
    ({ s, last }) =>
      (!feature || s.feature === feature) &&
      (!status || last === status) &&
      [
        name(s),
        s.title,
        s.id,
        s.userSummary,
        s.feature,
        ...s.steps.flatMap((x) => [
          x.action,
          x.expected,
          x.displayAction,
          x.displayExpected,
        ]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q.trim().toLowerCase()),
  );
  return (
    <>
      <Title
        title="Scenarios"
        sub="Explore what people should be able to do in the product."
      />
      {!items.length ? (
        <Empty title="No scenarios yet">
          <p>
            Ask your test assistant to plan a scenario for a feature you want to
            check.
          </p>
          <Link to="/activity">View activity →</Link>
        </Empty>
      ) : (
        <>
          <div className="filtersBar">
            <div className="relative grow">
              <Search
                className="absolute left-4 top-3 text-muted-foreground"
                size={19}
              />
              <input
                aria-label="Find a scenario or feature"
                className="w-full pl-11"
                type="search"
                placeholder="Find a scenario or feature"
                value={q}
                onChange={(e) => update("q", e.target.value)}
              />
            </div>
            <select
              aria-label="Feature"
              value={feature}
              onChange={(e) => update("feature", e.target.value)}
            >
              <option value="">All features</option>
              {[...new Set(items.map(({ s }) => s.feature))].map((f) => (
                <option key={f} value={f}>
                  {human(f)}
                </option>
              ))}
            </select>
            <select
              aria-label="Latest result"
              value={status}
              onChange={(e) => update("status", e.target.value)}
            >
              <option value="">All results</option>
              {[...new Set(items.map((x) => x.last))].map((r) => (
                <option value={r} key={r}>
                  {r === "not_run" ? "Not run yet" : human(r)}
                </option>
              ))}
            </select>
          </div>
          {!filtered.length && (
            <Empty title="No matching scenarios">
              <Button onClick={() => set({})}>Clear filters</Button>
            </Empty>
          )}
          {Array.from(
            Map.groupBy(filtered, (x) => x.s.feature),
            ([f, group]) => (
              <section key={f}>
                <h2 className="label">
                  {human(f)} · {group.length}
                </h2>
                {group.map(({ s, last }) => (
                  <article className="card" key={s.id}>
                    <div className="between">
                      <h2>
                        <Link to={"/scenarios/" + s.id}>{name(s)}</Link>
                      </h2>
                      <Status value={last} />
                    </div>
                    {s.userSummary && <p>{s.userSummary}</p>}
                    <div className="journey">
                      {s.steps.slice(0, 3).map((step, i) => (
                        <div key={i}>
                          <b>{i + 1}</b>
                          <span className="line-clamp-2">
                            {step.displayAction || plain(step.action)}
                          </span>
                          {i < s.steps.length - 1 && <ChevronRight size={17} />}
                        </div>
                      ))}
                      {s.steps.length > 3 && (
                        <small>+{s.steps.length - 3} more</small>
                      )}
                    </div>
                    <div className="between ruled">
                      <div className="flex items-center gap-2 text-sm">
                        <Workflow size={18} />
                        {readiness(d, s)}
                      </div>
                      <div className="flex gap-2 flex-wrap">
                        <Sheet>
                          <SheetTrigger asChild>
                            <Button variant="ghost">Quick view</Button>
                          </SheetTrigger>
                          <SheetContent className="overflow-y-auto p-6 sm:max-w-lg">
                            <SheetTitle className="pr-6">{name(s)}</SheetTitle>
                            <SheetDescription>
                              {human(s.feature)} · {s.steps.length} steps
                            </SheetDescription>
                            <Steps s={s} />
                            <Link to={"/scenarios/" + s.id}>
                              Full details →
                            </Link>
                          </SheetContent>
                        </Sheet>
                        <Button asChild>
                          <Link to={"/scenarios/" + s.id}>
                            View scenario <ArrowRight />
                          </Link>
                        </Button>
                      </div>
                    </div>
                  </article>
                ))}
              </section>
            ),
          )}
        </>
      )}
    </>
  );
}
export function ScenarioPage({ d }: { d: State }) {
  const { id } = useParams(),
    s = d.scenarios.find((x) => x.id === id);
  if (!s)
    return (
      <Empty title="Scenario unavailable">
        <Link to="/scenarios">All scenarios</Link>
      </Empty>
    );
  const jobs = historyFor(d, s),
    last = s.steps.at(-1),
    expected = last?.displayExpected || last?.expected;
  return (
    <>
      <Link className="back" to="/scenarios">
        <ArrowLeft />
        Scenarios
      </Link>
      <Title
        title={name(s)}
        sub={s.userSummary}
        right={<Status value={result(jobs[0])} />}
      />
      <Tabs key={id} defaultValue="steps">
        <TabsList variant="line">
          <TabsTrigger value="steps">Scenario steps</TabsTrigger>
          <TabsTrigger value="runs">Run history</TabsTrigger>
          <TabsTrigger value="details">Technical details</TabsTrigger>
        </TabsList>
        <TabsContent value="steps">
          <div className="columns">
            <div>
              <section className="card">
                {!!s.prerequisites?.length && (
                  <div className="mb-6">
                    <h2>Before you start</h2>
                    {s.prerequisites.map((x, i) => (
                      <p key={i}>{x}</p>
                    ))}
                  </div>
                )}
                <Steps s={s} />
              </section>
              {s.evaluation && (
                <section className="card">
                  <h2>Passing score · {s.evaluation.passingScore}/100</h2>
                  {s.evaluation.criteria.map((c) => (
                    <div key={c.name} className="row">
                      <div>
                        <h3>{c.name}</h3>
                        <p>{c.description}</p>
                      </div>
                    </div>
                  ))}
                </section>
              )}
            </div>
            <aside>
              {expected && (
                <div className="card goal">
                  <h3>
                    <Flag />
                    Expected result
                  </h3>
                  <p>{plain(expected)}</p>
                </div>
              )}
              <div className="card">
                <h2>About this scenario</h2>
                <div className="row">
                  <Layers />
                  {human(s.feature)}
                </div>
                <div className="row">
                  <Monitor />
                  {
                    {
                      ui: "Web browser",
                      api: "API",
                      hybrid: "Browser and API",
                    }[s.surface]
                  }
                </div>
                <div className="row">
                  <ListChecks />
                  {readiness(d, s)}
                </div>
                {jobs.length > 0 && (
                  <Link className="row" to={"/runs/" + jobs[0].id}>
                    Latest run <ArrowRight />
                  </Link>
                )}
              </div>
            </aside>
          </div>
        </TabsContent>
        <TabsContent value="runs">
          <RunList jobs={jobs} d={d} />
        </TabsContent>
        <TabsContent value="details">
          <div className="card">
            <pre>{JSON.stringify(s, null, 2)}</pre>
          </div>
        </TabsContent>
      </Tabs>
    </>
  );
}
