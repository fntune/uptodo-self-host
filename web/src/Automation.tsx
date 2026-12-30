import { useEffect, useState } from "react";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { RemoteRepository } from "./storage";

const amount = z.number().int().nonnegative();
const run = z.object({
  id: z.uuid(),
  routine: z.enum(["bookmark-digest", "kb-maintenance", "bookmark-reconcile"]),
  scheduledDate: z.iso.date(),
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  state: z.enum(["complete", "partial", "blocked"]),
  result: z.object({
    reason: z.enum(["budget", "credentials", "rateLimit", "source", "busy"]).optional(),
    pages: amount.optional(),
  }),
  resources: z.array(z.object({ id: ID, title: z.string() })),
  suggestions: z.array(z.object({ theme: z.string(), resourceIds: z.array(ID) })),
});
const automation = z.object({
  history: z.object({ runs: z.array(run) }),
  spend: z.object({ availableMicros: amount, reservedMicros: amount, unresolvedMicros: amount }),
});
type ViewState =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "loaded"; value: z.infer<typeof automation> };

const titles = {
  "bookmark-digest": "Bookmark digest",
  "kb-maintenance": "Knowledge review",
  "bookmark-reconcile": "Bookmark reconciliation",
};
const reasons = {
  budget: "Monthly allowance reached",
  credentials: "X connection needs attention",
  rateLimit: "X asked UpTodo to wait",
  source: "The source could not be read",
  busy: "A scan is already running",
};
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const localTime = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata",
});

export function Automation({ repository, onOpen }: { repository: RemoteRepository; onOpen(id: string): void }) {
  const [opened, setOpened] = useState(false);
  return <details className="mcp-setting" onToggle={event => setOpened(event.currentTarget.open)}>
    <summary><strong>Bookmark automation</strong></summary>
    {opened ? <AutomationHistory repository={repository} onOpen={onOpen} /> : null}
  </details>;
}

function AutomationHistory({ repository, onOpen }: { repository: RemoteRepository; onOpen(id: string): void }) {
  const [view, setView] = useState<ViewState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void repository.automation(controller.signal).then(value => {
      if (!controller.signal.aborted) setView({ kind: "loaded", value: automation.parse(value) });
    }).catch(() => {
      if (!controller.signal.aborted) setView({ kind: "unavailable" });
    });
    return () => controller.abort();
  }, [repository, attempt]);
  const refresh = () => {
    setView({ kind: "loading" });
    setAttempt(value => value + 1);
  };
  if (view.kind === "loading") return <p role="status">Loading bookmark activity…</p>;
  if (view.kind === "unavailable") return <p role="status">Bookmark activity is unavailable. <button onClick={refresh}>Retry</button></p>;
  const { history, spend } = view.value;
  const held = spend.reservedMicros + spend.unresolvedMicros;
  return <>
    <p>{dollars.format(spend.availableMicros / 1_000_000)} available this month. {held
      ? `${dollars.format(held / 1_000_000)} held for pending or unconfirmed usage.`
      : ""}</p>
    <button onClick={refresh}>Refresh activity</button>
    {history.runs.length ? history.runs.slice(0, 10).map(value => <section key={value.id}>
      <h4>{titles[value.routine]} · <time dateTime={value.scheduledDate}>{value.scheduledDate}</time></h4>
      <p>{value.state === "complete" ? "Complete" : value.state === "partial" ? "Partially complete" : "Waiting"}
        {value.result.reason ? ` · ${reasons[value.result.reason]}` : ""}
        {value.result.pages ? ` · ${value.result.pages} pages checked` : ""}</p>
      <p>{localTime.formatRange(new Date(value.windowStart), new Date(value.windowEnd))} IST</p>
      {value.suggestions.length ? <ul aria-label="Suggested themes">{value.suggestions.map(suggestion =>
        <li key={suggestion.theme}>{suggestion.theme} · {suggestion.resourceIds.length} saved items</li>)}</ul> : null}
      {value.resources.length ? <ul aria-label="Referenced captures">{value.resources.map(resource =>
        <li key={resource.id}><button onClick={() => onOpen(resource.id)}>{resource.title}</button></li>)}</ul> : null}
    </section>) : <p>No bookmark activity yet.</p>}
  </>;
}
