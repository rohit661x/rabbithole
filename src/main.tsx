import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { checkName, countPapers, featured, loadMine, loadNodes, loadRecent, loadRun, type Node, nudge, openLab, type Run, supabase } from "./data";
import { Hole, Rabbit } from "./Hole";
import { Home } from "./Home";
import { RequestCard, RequestDraft } from "./Request";
import { YourRuns } from "./Runs";
import { RunPage } from "./RunPage";
import { type Card, cardFromPrepared, newCard } from "./runlogic";
import { Spec } from "./Spec";
import { type Draft, Start } from "./Start";
import { Feed, Stats, Trace } from "./Telemetry";
import "./style.css";

const STATUS = { draft: "Spec ready", survived: "Idea passed lab review", exhausted: "No idea passed lab review", failed: "Stopped" };
const ms = (s: string) => new Date(s).getTime();

// Play a finished dig back at speed, from its real timestamps.
function useReplay(run: Run | null, nodes: Node[], on: boolean, take: number) {
  const [t, setT] = useState(0);
  useEffect(() => {
    if (!on || !run || !nodes.length) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { setT(1); return; }
    const began = performance.now(), PLAY = 9000;
    const id = setInterval(() => setT(Math.min(1, (performance.now() - began) / PLAY)), 120); // play once, then rest on the result
    return () => clearInterval(id);
  }, [on, run?.id, nodes.length, take]);
  const order = useMemo(() => [...new Set(nodes.flatMap((n) => [ms(n.created_at), n.finished_at ? ms(n.finished_at) : 0]))].filter(Boolean).sort((a, b) => a - b), [nodes]);
  const now = order[Math.min(order.length - 1, Math.floor(t * order.length))] ?? 0;
  const seen = useMemo(() => !on ? nodes : nodes.filter((n) => ms(n.created_at) <= now).map((n) =>
    n.finished_at && ms(n.finished_at) <= now ? n
    : { ...n, output: null, status: nodes.some((k) => k.parent_id === n.id && k.role !== "tool" && ms(k.created_at) <= now) ? "waiting" as const : "running" as const }), [nodes, now, on]);
  return { seen, finished: !on ? run?.status !== "running" : t >= 1 };
}

// Mission control for one lab: telemetry, its spec, and what it has taught itself.
function LabPanel({ run, seen, version, note, onNew }: { run: Run; seen: Node[]; version: number; note: string; onNew: () => void }) {
  const [tab, setTab] = useState<"Activity" | "Spec" | "Playbook">("Activity");
  const lab = run.lab!;
  const lessons = seen.flatMap((n) => (n.role === "learner" && n.status === "done" && n.output?.lessons ? [{ n, list: n.output.lessons }] : []));
  return (
    <div className="lab">
      <h1>{lab.name}</h1>
      <p className="lede">{lab.mission}</p>
      <Stats run={run} seen={seen} version={version} />
      <div className="tabs" role="tablist">{(["Activity", "Spec", "Playbook"] as const).map((t) => <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>{t}{t === "Playbook" && lessons.length > 0 && <span>{lessons.flatMap((l) => l.list).length}</span>}</button>)}</div>
      {tab === "Activity" && <Feed seen={seen} />}
      {tab === "Spec" && <><h2>Checks every idea must pass</h2><ul className="gates">{lab.checks.map((c) => <li key={c.name}><b>{checkName(c.name)}</b><span>{c.question}</span></li>)}</ul><h2>Team, version {version}</h2><ul className="gates">{lab.team.map((t) => <li key={t.title}><b>{t.title}</b><span>{t.brief}</span></li>)}</ul></>}
      {tab === "Playbook" && (lessons.length ? <><p className="team">Rules this lab wrote for itself after its ideas failed.</p><ul className="lessons">{lessons.flatMap(({ n, list }) => list.map((l) => <li key={l}><em>Version {n.round + 1}</em>{l}</li>))}</ul></> : <p className="team">{run.status === "running" ? "Empty so far. The lab writes a rule each time its ideas fail." : "Empty. An idea passed before the lab had to learn."}</p>)}
      <button className="new" onClick={onNew}>Start another</button><p className="note" role="status">{note}</p>
    </div>
  );
}

const param = (k: string) => new URLSearchParams(location.search).get(k);
const LEGACY_MINE = "Saved to this browser. Anyone with a lab's link can view these public demo labs.";

function App() {
  const [id, setId] = useState(() => param("dig"));
  const [runId, setRunId] = useState(() => param("run")); // a private research run
  const [card, setCard] = useState<{ card: Card; labName?: string; key: number } | null>(null); // the editable request
  const [run, setRun] = useState<Run | null>(null);
  const [nodes, setNodes] = useState<Node[]>([]);
  const [allLabs, setAllLabs] = useState(false);
  const [recent, setRecent] = useState<Run[]>([]);
  const [mine, setMine] = useState<Run[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [typed, setTyped] = useState({ text: "", note: "" }); // handed back to the homepage if the first question fails
  const [take, setTake] = useState(0); // times the homepage replay was restarted
  const [opening, setOpening] = useState(false);
  const [line, setLine] = useState<string | null>(null); // waiting for a free spot
  const [note, setNote] = useState("");
  const [missing, setMissing] = useState(false);
  const [here, setHere] = useState(0);
  const [fresh, setFresh] = useState(0);

  // Load a lab, then follow it live.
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
    if (!id) { setRun(featured.run); setNodes(featured.nodes); return; }
    let timer = 0;
    const tick = async () => {
      let again = true;
      try { const r = await pull(id); again = r?.status === "running" || r?.status === "draft"; } catch { /* connection blip: keep trying */ }
      if (!off && again) timer = window.setTimeout(tick, 4000);
    };
    tick();
    const care = setInterval(() => { if (!document.hidden) nudge(); }, 45000);
    const ch = supabase.channel(`dig-${id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "nodes", filter: `run_id=eq.${id}` }, ({ new: n }) =>
        setNodes((all) => { const x = n as Node; return all.some((o) => o.id === x.id) ? all.map((o) => (o.id === x.id ? { ...o, ...x } : o)) : [...all, x]; }))
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "runs", filter: `id=eq.${id}` }, ({ new: r }) => setRun((old) => { const x = r as Run; return { ...old, ...x, lab: x.lab ?? old?.lab ?? null, finding: x.finding ?? old?.finding ?? null }; })) // large unchanged columns can be missing from an update
      .subscribe();
    return () => { off = true; clearTimeout(timer); clearInterval(care); supabase.removeChannel(ch); };
  }, [id]);

  useEffect(() => { loadMine().then(setMine); }, [id]);

  // Everyone's digs, live, and who else is here.
  useEffect(() => {
    let due = 0;
    const load = () => { due = 0; loadRecent().then(setRecent); loadMine().then(setMine); };
    const refresh = () => { due ||= window.setTimeout(load, 2500); }; // many labs update at once
    loadRecent().then(setRecent);
    const ch = supabase.channel("field", { config: { presence: { key: crypto.randomUUID() } } });
    ch.on("postgres_changes", { event: "*", schema: "public", table: "runs" }, refresh)
      .on("presence", { event: "sync" }, () => setHere(Object.keys(ch.presenceState()).length))
      .subscribe((s) => { if (s === "SUBSCRIBED") ch.track({ at: Date.now() }); });
    const back = () => { setId(param("dig")); setRunId(param("run")); setCard(null); setDraft(null); };
    addEventListener("popstate", back);
    return () => { clearTimeout(due); supabase.removeChannel(ch); removeEventListener("popstate", back); };
  }, []);

  const go = (next: string | null) => { history.pushState(null, "", next ? `?dig=${next}` : location.pathname); setId(next); setRunId(null); setCard(null); setAllLabs(false); setNote(""); setDraft(null); setTyped({ text: "", note: "" }); setFresh((f) => f + 1); scrollTo(0, 0); };
  const goRun = (rid: string) => { history.pushState(null, "", `?run=${encodeURIComponent(rid)}`); setRunId(rid); setId(null); setCard(null); setDraft(null); scrollTo(0, 0); };
  const compose = (c: Card, labName?: string) => { if (location.search) history.pushState(null, "", location.pathname); setId(null); setRunId(null); setDraft(null); setCard({ card: c, labName, key: Date.now() }); scrollTo(0, 0); };
  const direct = (seed = "") => compose(newCard({ question: seed }));
  const open = async () => {
    const rid = run!.id;
    setOpening(true); if (line !== rid) setNote("");
    try { await openLab(rid); setLine(null); const r = await loadRun(rid).catch(() => null); if (r) setRun((old) => (old?.id === rid ? r : old)); }
    catch (e) {
      const m = (e as Error).message, full = m.startsWith("Ten labs");
      setLine(full ? rid : null);
      setNote(full ? "Ten labs are digging right now. Keep this page open and yours will start when a spot frees up, or watch one below." : m);
    } finally { setOpening(false); }
  };
  const share = async () => {
    try { await navigator.clipboard.writeText(`${location.origin}/?dig=${run!.id}`); setNote("Link copied."); } catch { setNote(`${location.origin}/?dig=${run!.id}`); }
  };

  const { seen, finished } = useReplay(run, nodes, !id, take);
  const agents = seen.filter((n) => n.role !== "tool").length;
  const version = Math.max(1, ...seen.filter((n) => n.role === "learner" && n.status === "done").map((n) => n.round + 1));
  const papers = countPapers(seen);
  const spec = id && run?.status === "draft";
  useEffect(() => {
    if (!spec || line !== id) return;
    const t = setInterval(open, 10000);
    return () => clearInterval(t);
  }, [spec, line, id]);

  const room = recent.filter((r) => !mine.some((m) => m.id === r.id));
  // The homepage shows three of each list. Only the room's list expands there.
  const list = (title: string, runs: Run[], fine?: string, expands = false) => runs.length > 0 && <div className="field">
    <h2>{title}</h2>
    <ul id={expands ? "room-labs" : undefined}>{(id || (expands && allLabs) ? runs : runs.slice(0, 3)).map((r) => (
      <li key={r.id}>
        <button className={r.id === id ? "on" : ""} onClick={() => go(r.id)}>
          <span>{r.question}</span>
          <em className={r.status}>{r.status === "running" ? `Cycle ${r.version} running` : STATUS[r.status]}</em>
        </button>
      </li>
    ))}</ul>
    {!id && expands && runs.length > 3 && <button className="list-toggle" aria-expanded={allLabs} aria-controls="room-labs" onClick={() => setAllLabs(!allLabs)}>{allLabs ? "Show fewer labs" : `View all ${runs.length} recent labs`}</button>}
    {fine && <p className="fine">{fine}</p>}
  </div>;

  const begin = (topic: string) => { setDraft({ crumbs: [topic], writing: false }); setFresh((f) => f + 1); scrollTo(0, 0); };
  if (runId) return <RunPage key={runId} id={runId} onHome={() => go(null)} onNewRequest={direct} />;
  if (card) return (
    <main className="composing">
      <section className="surface">
        <header><button className="brand" onClick={() => go(null)}><Rabbit />Rabbithole</button></header>
        <div className="ask">
          <h1>{card.labName ? "Check your request" : "Ask it precisely"}</h1>
          <p className="lede">{card.labName ? "This is everything the run will be held to. Edit the question, scope, sources and limits; nothing is spent until you start it." : "Write the question as you would hand it to a research assistant. Add scope to rule topics in or out, then set the spending cap."}</p>
          <ul className="how">
            <li>The lab proposes competing hypotheses and tries to knock each one down against review criteria it fixes before reviewing.</li>
            <li>If none survive, it revises its strategy and runs another cycle, within your cap.</li>
            <li>You get a private report: what passed, what failed, the sources, and a proposed next test.</li>
          </ul>
          <button className="quiet" onClick={() => go(null)}>Start over</button>
        </div>
      </section>
      <section className="under"><div className="desk"><RequestCard key={card.key} initial={card.card} labName={card.labName} onStarted={goRun} /></div></section>
    </main>
  );
  if (!id && !draft) return (
    <Home key={fresh} seen={seen} finished={finished} here={here} typed={typed} onStart={begin} onDirect={() => direct()} onExplore={() => go(featured.run.id)} onReplay={() => setTake((t) => t + 1)}
      labs={<><YourRuns onOpen={goRun} />{list("Your public demo labs (legacy)", mine, LEGACY_MINE)}{list("Public demo labs from the room", room, undefined, true)}</>} />
  );
  return (
    <main className={id ? "inside" : ""}>
      <section className="surface">
        <header><button className="brand" onClick={() => go(null)}><Rabbit />Rabbithole</button>{here > 1 && <span className="here">{here} people here now</span>}</header>
        {!id ? <Start key={fresh} topic={draft!.crumbs[0]} onDraft={setDraft} onPrepared={(p) => compose(cardFromPrepared(p), p.lab_name || draft!.crumbs[0])} onDirect={direct} onBack={(text = "", note = "") => { setTyped({ text, note }); setDraft(null); setFresh((f) => f + 1); }} />
          : spec ? <div className="ask"><h1>Your spec is ready</h1><p className="lede">This is the whole lab: what it looks for, who is on the team and what counts as a pass. Open it and the agents start digging.</p><button className="open" disabled={opening} onClick={open}>{opening ? "Opening" : "Open the lab"}</button><p className="note" role="status">{note}</p><button className="quiet" onClick={() => go(null)}>Start over</button></div>
          : run?.lab ? <LabPanel run={run} seen={seen} version={version} note={note} onNew={() => go(null)} />
          : <div className="ask"><h1>{missing ? "This lab does not exist" : run?.status === "failed" ? "No lab for this one" : "Opening the lab"}</h1>{run?.error && <p className="lede">{run.error}</p>}{(missing || run) && <button className="new" onClick={() => go(null)}>Start another</button>}</div>}
        {!draft && (!spec || line === id) && <>
          {list("Your public demo labs (legacy)", mine, LEGACY_MINE)}
          {list("Public demo labs from the room", room, undefined, true)}
        </>}
      </section>
      <section className="under">
        {draft && !id ? <div className="desk"><RequestDraft crumbs={draft.crumbs} writing={draft.writing} /></div>
          : spec ? <Spec lab={run.lab} crumbs={[]} cycles={run.max_cycles} />
          : run ? <>
            <div className="topsoil">
              <div><p><b>{run.lab?.name ?? "Designing a lab"}</b><span className="v">version {version}</span></p><p className="count">{run.question}</p></div>
              <p className="count">{agents} agents, {papers} papers</p>
            </div>
            <Hole key={run.id} run={run} nodes={seen} showFinding={finished} onFinding={share} />
            <Trace seen={seen} all={nodes} live={run.status === "running"} />
          </> : <div className="empty">{missing ? "" : id ? "Opening the lab" : <span className="waking"><span className="running"><span className="burrow"><Rabbit /></span></span>Digging up a real lab</span>}</div>}
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
