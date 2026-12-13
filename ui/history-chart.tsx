import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Legend,
} from "recharts";
import { result, jobDate, type Job } from "./model.ts";
export default function HistoryChart({ jobs }: { jobs: Job[] }) {
  const days = new Map<
    string,
    { day: string; Passed: number; Failed: number; Other: number }
  >();
  for (const j of jobs.slice().reverse()) {
    const day = jobDate(j).toLocaleDateString(),
      entry = days.get(day) || { day, Passed: 0, Failed: 0, Other: 0 };
    entry[
      result(j) === "passed"
        ? "Passed"
        : result(j) === "failed"
          ? "Failed"
          : "Other"
    ]++;
    days.set(day, entry);
  }
  return (
    <div className="card">
      <h2>Recent runs by day</h2>
      <ResponsiveContainer width="100%" height={185}>
        <BarChart data={[...days.values()].slice(-14)}>
          <XAxis dataKey="day" fontSize={12} />
          <YAxis allowDecimals={false} width={30} />
          <Tooltip />
          <Legend />
          {["Passed", "Failed", "Other"].map((key, i) => (
            <Bar
              key={key}
              dataKey={key}
              maxBarSize={40}
              stackId="runs"
              fill={["#08796d", "#c74c45", "#708199"][i]}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
