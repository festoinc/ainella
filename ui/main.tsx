import "./style.css";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import {
  HashRouter,
  NavLink,
  Routes,
  Route,
  Navigate,
  useNavigate,
  useLocation,
} from "react-router-dom";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  Layers,
  Search,
  ListChecks,
  LayoutDashboard,
  CirclePlay,
  ChartPie,
  Activity as Pulse,
  Settings2,
  Eye,
  EyeOff,
  LogOut,
  ArrowRight,
  PanelsTopLeft,
} from "lucide-react";
import {
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandItem,
} from "./components/ui/command.tsx";
import { Button } from "./components/ui/button.tsx";
import { Skeleton } from "./components/ui/skeleton.tsx";
import { Status, Title } from "./components/common.tsx";
import { name, type State, type Load } from "./model.ts";
import { Library, ScenarioPage } from "./scenarios.tsx";
import { Runs, RunPage } from "./runs.tsx";
import { Coverage, Overview, Project } from "./workspace.tsx";
import { Activity } from "./activity.tsx";
const nav = [
  ["Scenarios", ListChecks],
  ["Overview", LayoutDashboard],
  ["Runs", CirclePlay],
  ["Coverage", ChartPie],
  ["Activity", Pulse],
  ["Project", Settings2],
] as const;
const brand = (
  <div className="brand">
    <Layers />
    Ainella
  </div>
);
const client = new QueryClient();
function Workspace({
  data: d,
  load,
  logout,
  error,
}: {
  data: State;
  load: Load;
  logout: () => void;
  error: boolean;
}) {
  const [open, setOpen] = useState(false),
    go = useNavigate(),
    location = useLocation();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    window.scrollTo(0, 0);
    document.title =
      "Ainella · " +
      (nav.find(([label]) =>
        location.pathname.startsWith("/" + label.toLowerCase()),
      )?.[0] || "Workspace");
  }, [location.pathname]);
  return (
    <>
      <a
        href="#content"
        className="sr-only focus:not-sr-only"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("content")?.focus();
        }}
      >
        Skip to content
      </a>
      <div className="sidebar">
        {brand}
        <nav>
          {nav.map(([label, Icon]) => (
            <NavLink key={label} to={"/" + label.toLowerCase()}>
              <Icon />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="access">
          <Eye />
          Read-only access
        </div>
      </div>
      <main>
        <header>
          <div className="flex items-center gap-2 min-w-0">
            <PanelsTopLeft className="shrink-0" />
            <strong className="truncate">
              {d.project?.name || "Workspace"}
            </strong>
          </div>
          <div className="flex items-center gap-3">
            <Button
              variant="outline"
              aria-label="Search scenarios"
              onClick={() => setOpen(true)}
            >
              <Search />
              <span className="hidden sm:inline">Find scenario ⌘ K</span>
            </Button>
            <div className="hidden md:block">
              <Status value={error ? "offline" : "connected"} />
            </div>
            <Button
              variant="ghost"
              aria-label="Disconnect"
              title="Disconnect"
              onClick={logout}
            >
              <LogOut />
            </Button>
          </div>
        </header>
        <CommandDialog
          open={open}
          onOpenChange={setOpen}
          title="Find scenario"
          description="Search by name or feature"
        >
          <CommandInput placeholder="Find a scenario…" />
          <CommandList>
            <CommandEmpty>No matching scenarios</CommandEmpty>
            {d.scenarios.map((s) => (
              <CommandItem
                key={s.id}
                value={s.id + " " + name(s) + " " + s.feature}
                onSelect={() => {
                  setOpen(false);
                  go("/scenarios/" + s.id);
                }}
              >
                {name(s)}
              </CommandItem>
            ))}
          </CommandList>
        </CommandDialog>
        <div id="content" tabIndex={-1}>
          {error && (
            <p role="alert">Refresh failed. Showing the last available data.</p>
          )}
          <Routes>
            <Route path="/scenarios" element={<Library d={d} />} />
            <Route path="/scenarios/:id" element={<ScenarioPage d={d} />} />
            <Route path="/runs" element={<Runs d={d} />} />
            <Route path="/runs/:id" element={<RunPage d={d} load={load} />} />
            <Route path="/overview" element={<Overview d={d} />} />
            <Route path="/coverage" element={<Coverage d={d} />} />
            <Route path="/project" element={<Project d={d} />} />
            <Route
              path="/activity"
              element={
                <>
                  <Title
                    title="Activity"
                    sub="Follow test preparation and project updates."
                  />
                  <Activity
                    jobs={d.jobs}
                    load={load}
                    revision={d.events[0]?.seq || 0}
                  />
                </>
              }
            />
            <Route path="*" element={<Navigate to="/scenarios" replace />} />
          </Routes>
        </div>
      </main>
    </>
  );
}
function App() {
  const [attempt, nextAttempt] = useState(0),
    [token, set] = useState(""),
    [visible, show] = useState(false);
  const load: Load = (path) =>
    fetch("/api/v1/" + path, {
      headers: { Authorization: "Bearer " + token },
      cache: "no-store",
    });
  const { data, error, isFetching } = useQuery<State>({
    queryKey: ["workspace", attempt],
    gcTime: 0,
    enabled: !!token,
    queryFn: async () => {
      const r = await load("state");
      if (!r.ok)
        throw Error(
          r.status === 401
            ? "Check your access token."
            : "Workspace unavailable.",
        );
      return r.json();
    },
    retry: false,
    refetchInterval: (query) => (query.state.data ? 3500 : false),
  });
  if (data && token)
    return (
      <Workspace
        data={data}
        load={load}
        error={!!error}
        logout={() => {
          client.clear();
          set("");
        }}
      />
    );
  return (
    <div className="login">
      {brand}
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          const next = String(
            new FormData(e.currentTarget).get("token"),
          ).trim();
          if (!next) return;
          nextAttempt((n) => n + 1);
          set(next);
          show(false);
        }}
      >
        <h1>Open workspace</h1>
        <p>Enter your access token to view scenarios and test results.</p>
        <label htmlFor="token">Access token</label>
        <div className="relative">
          <input
            id="token"
            name="token"
            required
            pattern=".*\S.*"
            type={visible ? "text" : "password"}
            placeholder="Paste your token"
            className="w-full pr-12"
          />
          <Button
            type="button"
            className="absolute right-1 top-1"
            variant="ghost"
            aria-label={visible ? "Hide token" : "Show token"}
            onClick={() => show(!visible)}
          >
            {visible ? <EyeOff /> : <Eye />}
          </Button>
        </div>
        {error && <p role="alert">{error.message}</p>}
        <Button className="mt-5 w-full" disabled={isFetching}>
          Connect
          <ArrowRight />
        </Button>
        {isFetching && <Skeleton className="mt-3 h-2" />}
        <p className="text-sm mt-5">
          Need a token? Ask the person who set up Ainella.
        </p>
      </form>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <HashRouter>
      <App />
    </HashRouter>
  </QueryClientProvider>,
);
