import { useEffect, useState } from "react";
import { checkName, countPapers, type Node, type Run } from "./data";

const ms = (s: string) => new Date(s).getTime();
const clock = (t: number) => { const s = Math.max(0, Math.round(t / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`; };
const work = (n: Node) => n.role !== "director" && n.role !== "tool";

export function useNow(live: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!live) return; const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, [live]);
  return now;
}

// Every agent as a bar on a shared clock, packed into as few lanes as possible.
export function Trace({ seen, all, live }: { seen: Node[]; all: Node[]; live: boolean }) {
  const now = useNow(live);
  if (!all.length) return null;
  const start = ms(all[0].created_at);
  const end = Math.max(live ? now : 0, ...all.map((n) => ms(n.finished_at ?? n.created_at)), start + 1000);
  const at = (t: number) => ((t - start) / (end - start)) * 100;
  const free: number[] = [], lane = new Map<string, number>();
  for (const n of all.filter(work)) {
    const s = ms(n.created_at), e = n.finished_at ? ms(n.finished_at) : end;
    let l = free.findIndex((f) => f <= s); if (l < 0) l = free.length;
    free[l] = e; lane.set(n.id, l);
  }
  const edge = live ? end : Math.max(start, ...seen.map((n) => ms(n.status === "running" || n.status === "waiting" || !n.finished_at ? n.created_at : n.finished_at)));
  const cycles = seen.filter((n) => n.role === "learner" && n.status === "done" && n.finished_at);
  return (
    <div className="trace" role="img" aria-label={`Trace of ${seen.filter(work).length} agents over ${clock(end - start)}`}>
      <div className="lanes" style={{ height: Math.max(4, free.length) * 9 + 4 }}>
        {cycles.map((c) => <s key={c.id} style={{ left: `${at(ms(c.finished_at!))}%` }} />)}
        {seen.filter(work).map((n) => {
          const s = ms(n.created_at), done = n.status !== "running" && n.status !== "waiting" && n.status !== "queued" && n.finished_at;
          const e = done ? ms(n.finished_at!) : Math.max(edge, s);
          return <i key={n.id} title={n.title} className={`${n.role} ${n.status}`} style={{ left: `${at(s)}%`, width: `max(4px, ${at(e) - at(s)}%)`, top: (lane.get(n.id) ?? 0) * 9 + 2 }} />;
        })}
      </div>
      <p><span>0s</span><span className="key"><i className="explorer done" />Reading<i className="synthesizer done" />Inventing<i className="skeptic done" />Passed<i className="skeptic killed" />Failed<i className="learner done" />Learning</span><span>{clock(end - start)}</span></p>
    </div>
  );
}

const said = (n: Node): string | null =>
  n.role === "explorer" && n.output?.gap ? n.output.gap
  : n.role === "synthesizer" && n.output?.candidates ? `Proposed ${n.output.candidates.map((c) => c.name).join(", ")}.`
  : n.role === "skeptic" && n.output?.checks ? (n.status === "killed" ? `Failed: ${n.output.checks.filter((c) => !c.pass).map((c) => checkName(c.name).toLowerCase()).join(", ") || "could not be checked"}.` : "Passed every check.")
  : n.role === "learner" && n.output?.lessons ? `New rule: ${n.output.lessons[0]}`
  : n.output?.error ?? null;

export function Stats({ run, seen, version }: { run: Run; seen: Node[]; version: number }) {
  const live = run.status === "running", now = useNow(live);
  const tools = seen.filter((n) => n.role === "tool");
  const from = ms(run.started_at ?? run.created_at);
  const rows: [string, string][] = [
    [live ? "Running for" : "Finished in", clock((run.finished_at ? ms(run.finished_at) : now) - from)], ["Cycle", `${version} of ${run.max_cycles}`],
    ["Agents", String(seen.length - tools.length)], ["Searches", String(tools.length)],
    ["Papers found", String(countPapers(tools))], ["Tokens", run.tokens > 999 ? `${Math.round(run.tokens / 1000)}k` : String(run.tokens)],
  ];
  return <dl className="stats">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

export function Feed({ seen }: { seen: Node[] }) {
  const items = seen.filter((n) => n.finished_at && said(n)).sort((a, b) => ms(b.finished_at!) - ms(a.finished_at!)).slice(0, 30);
  const busy = seen.filter((n) => n.status === "running" && n.role !== "tool").length;
  return (
    <div className="feed">
      {busy > 0 && <p className="busy">{busy} {busy === 1 ? "agent" : "agents"} working</p>}
      <ul>{items.map((n) => <li key={n.id} className={`${n.role} ${n.status}`}><b>{n.title}</b>{said(n)}</li>)}</ul>
      {!items.length && !busy && <p className="busy">Waking the team</p>}
    </div>
  );
}
