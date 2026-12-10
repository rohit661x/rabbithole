import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { launch, loadFeatured, loadNodes, loadRecent, loadRun, type Node, type Run, supabase } from "./data";
import { Hole, Rabbit } from "./Hole";
import "./style.css";

const IDEAS = ["Whale song", "Why we forget dreams", "Battery fires", "AI models that lie", "Sourdough"];
const ms = (s: string) => new Date(s).getTime();

// Play a finished dig back at speed, from its real timestamps.
function useReplay(run: Run | null, nodes: Node[], on: boolean) {
  const [t, setT] = useState(0);
  useEffect(() => {
    if (!on || !run || !nodes.length) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { setT(1); return; }
    const began = performance.now(), PLAY = 15000, REST = 10000;
    const id = setInterval(() => setT(Math.min(1, ((performance.now() - began) % (PLAY + REST)) / PLAY)), 120);
    return () => clearInterval(id);
  }, [on, run?.id, nodes.length]);
  const order = useMemo(() => [...new Set(nodes.flatMap((n) => [ms(n.created_at), n.finished_at ? ms(n.finished_at) : 0]))].filter(Boolean).sort((a, b) => a - b), [nodes]);
  const now = order[Math.min(order.length - 1, Math.floor(t * order.length))] ?? 0;
  const seen = useMemo(() => !on ? nodes : nodes.filter((n) => ms(n.created_at) <= now).map((n) =>
    n.finished_at && ms(n.finished_at) <= now ? n
    : { ...n, status: nodes.some((k) => k.parent_id === n.id && k.role !== "tool" && ms(k.created_at) <= now) ? "waiting" as const : "running" as const }), [nodes, now, on]);
  return { seen, finished: !on ? run?.status !== "running" : t >= 1 };
}

// The bespoke environment this area got, and what it has taught itself so far.
function LabPanel({ run, seen, version, onNew, note }: { run: Run; seen: Node[]; version: number; onNew: () => void; note: string }) {
  const lab = run.lab;
  const learned = seen.filter((n) => n.role === "learner" && n.output?.lessons);
  if (!lab) return <div className="lab"><h1>{run.status === "failed" ? "No lab for this one" : "Designing a lab"}</h1><p className="lede">{run.status === "failed" ? run.error : `Choosing specialists, sources and checks for “${run.question}”.`}</p>{run.status === "failed" && <button className="new" onClick={onNew}>Build another lab</button>}</div>;
  return (
    <div className="lab">
      <h1>{lab.name}</h1>
      <p className="lede">{lab.mission}</p>
      <h2>Checks every idea must pass</h2>
      <ul className="gates">{lab.checks.map((c) => <li key={c.name}><b>{c.name}</b><span>{c.question}</span></li>)}</ul>
      <h2>Team, version {version}</h2>
      <p className="team">{lab.team.map((t) => t.title).join(", ")}</p>
      <h2>What it has taught itself</h2>
      {learned.length ? <ul className="lessons">{learned.flatMap((n) => n.output!.lessons!.map((l) => <li key={l}>{l}</li>))}</ul> : <p className="team">{run.status === "running" ? "Nothing yet. It learns when ideas fail." : "It found an idea before it had to."}</p>}
      <button className="new" onClick={onNew}>Build another lab</button><p className="note" role="status">{note}</p>
    </div>
  );
}

function App() {
  const [id, setId] = useState(() => new URLSearchParams(location.search).get("dig"));
  const [run, setRun] = useState<Run | null>(null);
  const [nodes, setNodes] = useState<Node[]>([]);
  const [recent, setRecent] = useState<Run[]>([]);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [missing, setMissing] = useState(false);
  const [here, setHere] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);

  // Load a dig, then follow it live.
  useEffect(() => {
    let off = false;
    setNodes([]); setRun(null); setMissing(false);
    const pull = async (rid: string) => {
      const [r, n] = await Promise.all([loadRun(rid), loadNodes(rid)]);
      if (off) return;
      if (!r) return setMissing(true);
      setRun(r); setNodes(n);
      return r;
    };
    if (!id) { loadFeatured().then((r) => { if (r && !off) pull(r.id); }); return () => { off = true; }; }
    let timer = 0;
    const tick = async () => { const r = await pull(id); if (!off && r?.status === "running") timer = window.setTimeout(tick, 4000); };
    tick();
    const ch = supabase.channel(`dig-${id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "nodes", filter: `run_id=eq.${id}` }, ({ new: n }) =>
        setNodes((all) => { const x = n as Node; return all.some((o) => o.id === x.id) ? all.map((o) => (o.id === x.id ? x : o)) : [...all, x]; }))
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "runs", filter: `id=eq.${id}` }, ({ new: r }) => setRun(r as Run))
      .subscribe();
    return () => { off = true; clearTimeout(timer); supabase.removeChannel(ch); };
  }, [id]);

  // Everyone's digs, live, and who else is here.
  useEffect(() => {
    const refresh = () => loadRecent().then(setRecent);
    refresh();
    const ch = supabase.channel("field", { config: { presence: { key: crypto.randomUUID() } } });
    ch.on("postgres_changes", { event: "*", schema: "public", table: "runs" }, refresh)
      .on("presence", { event: "sync" }, () => setHere(Object.keys(ch.presenceState()).length))
      .subscribe((s) => { if (s === "SUBSCRIBED") ch.track({ at: Date.now() }); });
    const back = () => setId(new URLSearchParams(location.search).get("dig"));
    addEventListener("popstate", back);
    return () => { supabase.removeChannel(ch); removeEventListener("popstate", back); };
  }, []);

  const go = (next: string | null) => { history.pushState(null, "", next ? `?dig=${next}` : location.pathname); setId(next); setNote(""); };
  const dig = async (question: string) => {
    const text = question.trim();
    if (text.length < 3) { setNote("Name a research area first, like one of the examples."); input.current?.focus(); return; }
    setBusy(true); setNote("");
    try { go(await launch(text)); setQ(""); } catch (e) { setNote((e as Error).message); } finally { setBusy(false); }
  };
  const share = async () => {
    await navigator.clipboard.writeText(`${location.origin}/?dig=${run!.id}`); setNote("Link copied.");
  };

  const { seen, finished } = useReplay(run, nodes, !id);
  const agents = seen.filter((n) => n.role !== "tool").length;
  const version = 1 + seen.filter((n) => n.role === "learner" && n.status === "done").length;
  const papers = seen.reduce((s, n) => s + (n.role === "tool" ? n.output?.count ?? 0 : 0), 0);

  return (
    <main>
      <section className="surface">
        <header><button className="brand" onClick={() => go(null)}><Rabbit />Rabbithole</button>{here > 1 && <span className="here">{here} people here now</span>}</header>
        {id && run ? <LabPanel run={run} seen={seen} version={version} onNew={() => go(null)} note={note} /> : <div className="ask">
          <h1>Name a research area. Get a lab that hunts for something new.</h1>
          <p className="lede">It builds a custom team of AI agents that read real papers and test every idea. When ideas fail, the lab learns why and rewrites itself.</p>
          <form onSubmit={(e) => { e.preventDefault(); dig(q); }}>
            <textarea ref={input} value={q} onChange={(e) => setQ(e.target.value)} maxLength={240} rows={2} aria-label="Research area or question" placeholder="Any niche: coral reefs, jet lag, medieval medicine"
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); dig(q); } }} />
            <button disabled={busy}>{busy ? "Building" : "Build the lab"}</button>
          </form>
          <p className="note" role="status">{note}</p>
          <div className="ideas">{IDEAS.map((i) => <button key={i} onClick={() => { setQ(i); input.current?.focus(); }}>{i}</button>)}</div>
        </div>}
        {recent.length > 0 && <div className="field">
          <h2>Labs from the room</h2>
          <ul>{recent.map((r) => <li key={r.id}><button className={r.id === id ? "on" : ""} onClick={() => go(r.id)}><span>{r.question}</span><em className={r.status}>{r.status === "running" ? `Cycle ${r.version} running` : r.status === "survived" ? "Found one" : "None passed"}</em></button></li>)}</ul>
        </div>}
      </section>
      <section className="under">
        {run && <div className="topsoil">
          <div><p><b>{run.lab?.name ?? "Designing a lab"}</b>{run.lab && <span className="v">version {version}</span>}</p><p className="count">{run.question}</p></div>
          <p className="count">{id ? "" : "Replay of a real run. "}{agents} agents, {papers} papers</p>
        </div>}
        {run ? <Hole key={run.id} run={run} nodes={seen} showFinding={finished} onFinding={share} />
          : <div className="empty">{missing ? "This lab does not exist. Build a new one." : id ? "Opening the lab" : "No labs yet. Build the first one."}</div>}
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
