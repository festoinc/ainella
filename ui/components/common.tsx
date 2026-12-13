import type { ReactNode } from "react";
import {
  CircleCheck,
  CircleDashed,
  CircleAlert,
  Clock3,
  Inbox,
  CodeXml,
} from "lucide-react";
import { Badge } from "./ui/badge.tsx";
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from "./ui/accordion.tsx";
import { human } from "../model.ts";
export function Status({ value }: { value: string }) {
  const [Icon, color] = ["completed", "passed", "connected"].includes(value)
    ? ([CircleCheck, "good"] as const)
    : ["failed", "interrupted"].includes(value)
      ? ([CircleAlert, "danger"] as const)
      : ["running", "queued"].includes(value)
        ? ([Clock3, "info"] as const)
        : value === "not_run"
          ? ([CircleDashed, "neutral"] as const)
          : ([CircleAlert, "warning"] as const);
  return (
    <Badge className={"status " + color}>
      <Icon />
      {value === "not_run" ? "Not run yet" : human(value)}
    </Badge>
  );
}
export function Title({
  title,
  sub,
  right,
}: {
  title: string;
  sub?: string;
  right?: ReactNode;
}) {
  return (
    <div className="between heading">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {right}
    </div>
  );
}
export function Empty({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <section className="card empty">
      <Inbox />
      <h2>{title}</h2>
      {children}
    </section>
  );
}
export function Details({ data }: { data: unknown }) {
  return (
    <Accordion type="single" collapsible>
      <AccordionItem value="raw">
        <AccordionTrigger className="justify-start">
          <CodeXml size={18} />
          Technical details
        </AccordionTrigger>
        <AccordionContent>
          <pre>{JSON.stringify(data, null, 2)}</pre>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
