import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { checkName, failName, type Finding, type Node, type Run } from "./data";
import { learned } from "./learned";
import { place, type Placed } from "./layout";

export function Rabbit({ asleep }: { asleep?: boolean }) {
  return (
    <svg viewBox="0 0 40 44" className="rabbit" aria-hidden="true">
      <ellipse cx="13.500" cy="12" rx="4" ry="11" transform="rotate(-9 13.500 12)" /><ellipse cx="26.500" cy="12" rx="4" ry="11" transform="rotate(9 26.500 12)" />
      <circle cx="20" cy="30" r="12" />
      {asleep ? <path d="M13 30q2.500 2 5 0M22 30q2.500 2 5 0" className="lid" /> : <><circle cx="15.500" cy="29" r="1.800" className="eye" /><circle cx="24.500" cy="29" r="1.800" className="eye" /></>}
      <ellipse cx="20" cy="34" rx="2" ry="1.400" className="nose" />
    </svg>
  );
}

const doing: Record<Node["role"], string> = { director: "Designing the lab", explorer: "Reading papers", synthesizer: "Connecting the clues", skeptic: "Running the checks", learner: "Learning from failure", tool: "Searching" };
const state = (n: Node) =>
  n.status === "running" || n.status === "queued" ? doing[n.role]
  : n.status === "waiting" ? "Waiting below"
  : n.status === "killed" ? (n.output?.checks?.length ? "Failed review" : "Review did not finish") : n.status === "failed" ? "Came back empty"
  : n.role === "skeptic" ? "Passed every check" : n.role === "synthesizer" ? "Proposed rival ideas" : n.role === "director" ? "Lab designed" : n.role === "learner" ? "Updated team and rules" : "Found a gap";

export function Hole({ run, nodes, showFinding, onFinding }: { run: Run; nodes: Node[]; showFinding: boolean; onFinding: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [open, setOpen] = useState<string | null>(null);
  const handsOff = useRef(0);
  // Let the room see the winner leap before the result card slides in.
  const [reveal, setReveal] = useState(showFinding);
  useEffect(() => { const t = setTimeout(() => setReveal(showFinding), showFinding ? 1900 : 0); return () => clearTimeout(t); }, [showFinding]);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(320, e.contentRect.width)));
    ro.observe(box.current!); return () => ro.disconnect();
  }, []);
  const { placed, links, height } = useMemo(() => place(nodes, width), [nodes, width]);

  // Follow the deepest live work, unless the person has taken over scrolling.
  const deepest = placed.reduce((m, p) => Math.max(m, p.y), 0);
  useEffect(() => {
    const el = box.current!;
    if (Date.now() - handsOff.current < 6000) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: reveal ? height - (width < 600 ? 16 : 200) : Math.max(0, deepest - el.clientHeight * 0.62), behavior: still ? "auto" : "smooth" });
  }, [deepest, reveal, height, width, run.id]);
  const grab = () => { handsOff.current = Date.now(); };
  const picked = placed.find((p) => p.node.id === open)?.node;

  return (
    <div className="hole-wrap">
      <div className="hole" ref={box} onWheel={grab} onTouchMove={grab} onKeyDown={grab} tabIndex={0} aria-label="The lab at work, growing downwards">
        <div className="soil" style={{ height: height + (reveal ? 0 : 60), minHeight: reveal ? undefined : "100%" }}>
          <svg className="roots" width={width} height={height} aria-hidden="true">
            {links.map((l) => <path key={l.id} d={l.d} pathLength={1} className={`root ${l.to.status} to-${l.to.role}`} />)}
          </svg>
          {placed.map((p) => <Agent key={p.node.id} p={p} open={open === p.node.id} onOpen={() => setOpen(open === p.node.id ? null : p.node.id)} />)}
        </div>
        {reveal && run.finding && <FindingCard run={run} nodes={nodes} f={run.finding} onShow={onFinding} />}
        {reveal && run.status === "failed" && <p className="finding failed">{run.error ?? "The lab stopped early."}</p>}
      </div>
      {picked && <Detail n={picked} tools={placed.find((p) => p.node.id === open)!.tools} onClose={() => setOpen(null)} />}
    </div>
  );
}

function Agent({ p, open, onOpen }: { p: Placed; open: boolean; onOpen: () => void }) {
  const { node: n } = p;
  const papers = p.tools.reduce((s, t) => s + (t.output?.count ?? 0), 0);
  return (
    <button className={`agent ${n.role} ${n.status} ${open ? "open" : ""}`} style={{ transform: `translate(${p.x}px, ${p.y}px)` }} onClick={onOpen} aria-expanded={open}>
      <span className="burrow"><Rabbit asleep={n.status === "waiting"} /></span>
      <span className="name">{n.title}</span>
      <span className="doing">{state(n)}</span>
      {n.role === "skeptic" && !!n.output?.checks?.length && <span className="marks" aria-label={`${n.output.checks.filter((c) => c.pass).length} of ${n.output.checks.length} checks passed`}>{n.output.checks.map((c) => <i key={c.name} className={c.pass ? "pass" : "fail"} />)}</span>}
      {n.role !== "skeptic" && p.tools.length > 0 && <span className="tool">{p.tools.some((t) => t.status === "running") ? `Searching ${p.tools.map((t) => t.title)[0]}` : `${papers} ${papers === 1 ? "paper" : "papers"} found`}</span>}
      {n.role === "learner" && n.output?.lessons?.[0] && <span className="rule"><b>New rule</b><span>{n.output.lessons[0]}</span></span>}
    </button>
  );
}

const Paper = ({ p }: { p: { title: string; year: number | null; url: string } }) => <a href={p.url} target="_blank" rel="noreferrer">{p.title}{p.year ? ` (${p.year})` : ""}</a>;

function Detail({ n, tools, onClose }: { n: Node; tools: Node[]; onClose: () => void }) {
  const o = n.output;
  return (
    <aside className="detail" aria-label={n.title}>
      <button className="close" onClick={onClose}>Close</button>
      <h3>{n.title}</h3>
      {n.brief && <p className="brief">{n.brief}</p>}
      {o?.learned && <><h4>What it learned</h4><p>{o.learned}</p></>}
      {o?.gap && <><h4>The gap it found</h4><p>{o.gap}</p></>}
      {o?.candidates?.map((c) => <div key={c.name}><h4>{c.name}</h4><p>{c.claim}</p></div>)}
      {!!o?.lessons?.length && <><h4>What it learned from failing</h4><ul>{o.lessons.map((l) => <li key={l}>{l}</li>)}</ul></>}
      {!!o?.checks?.length && <Checks list={o.checks} />}
      {o?.reason && <><h4>The reviewer's verdict</h4><p>{o.reason}</p></>}
      {o?.error && <p>{o.error}</p>}
      {tools.map((t) => (
        <div key={t.id}><h4>{t.title}: “{t.brief}”</h4><ul>{t.output?.papers?.slice(0, 5).map((p) => <li key={p.url}><Paper p={p} /></li>)}</ul></div>
      ))}
    </aside>
  );
}

const Checks = ({ list }: { list: { name: string; pass: boolean; note: string }[] }) => (
  <ul className="checks">{list.map((c) => <li key={c.name} className={c.pass ? "pass" : "fail"}><b>{checkName(c.name)}</b><span>{c.note}</span></li>)}</ul>
);

function FindingCard({ run, nodes, f, onShow }: { run: Run; nodes: Node[]; f: Finding; onShow: () => void }) {
  const won = run.status === "survived";
  const [copied, setCopied] = useState(false);
  const [why, setWhy] = useState(false);
  const l = useMemo(() => learned(nodes), [nodes]);
  return (
    <article className={`finding ${won ? "won" : ""}`}>
      <p className="stamp">{won ? `${(f.tried ?? 0) > 1 ? `${f.tried} ideas tried. ` : ""}This one passed all ${f.checks?.length ?? 0} AI review checks.` : "Nothing passed every check. This came closest."}</p>
      <p className="kicker">Hypothesis</p>
      <h2>{f.claim.replace(/^we hypothesi[sz]e that /i, "").replace(/^./, (c) => c.toUpperCase())}</h2>
      {l && <section className="learned" aria-label="What the lab learned">
        <div><h4>Version {l.first}</h4><b>{l.before.pass} of {l.before.of}</b><span>ideas passed {checkName(l.name)}</span></div>
        <div className="lesson"><h4>Then it wrote itself a rule</h4><q>{l.rule}</q></div>
        <div className="after"><h4>Version {l.last}</h4><b>{l.after.pass} of {l.after.of}</b><span>ideas passed {checkName(l.name)}</span></div>
      </section>}
      <p>{f.why}</p>
      <div className="acts"><button className="share" onClick={() => { onShow(); setCopied(true); }}>{copied ? "Link copied" : "Copy link to this lab"}</button></div>
      {!!f.checks?.length && <div className={why ? "" : "short"}><Checks list={f.checks} /><button className="quiet" aria-expanded={why} onClick={() => setWhy(!why)}>{why ? "Hide the reviewer's notes" : "Show the reviewer's notes"}</button></div>}
      <div className="cols">
        <section><h4>Related papers</h4><ul>{f.evidence.map((e) => <li key={e.url}><Paper p={e} /><span>{e.adds}</span></li>)}</ul></section>
        <section>
          <h4>How to prove it wrong</h4><p>{f.test}</p>
          {!!f.datasets?.length && <><h4>Open data to start from</h4><ul>{f.datasets.map((d) => <li key={d.url}><Paper p={d} /></li>)}</ul></>}
          {f.closest && <><h4>Closest existing work</h4><p><Paper p={f.closest} /></p><p>{f.closest.difference}</p></>}
        </section>
      </div>
      {!!f.rivals?.length && <div className="rivals"><h4>Other ideas it tried</h4><ul>{f.rivals.map((r) => <li key={r.claim}><b>{r.name}</b> {r.verdict === "survives" ? "passed too, but was less interesting to test." : r.failed?.length ? `failed: ${r.failed.map(failName).join(", ")}.` : "failed review."}</li>)}</ul></div>}
      <p className="fine">{won ? `A hypothesis worth testing, not a proven result. The reviewer compared it with ${f.checked} paper abstracts, so search further before you build on it.` : "Research often ends here. Launch the area again and the lab will try a different route."}</p>
    </article>
  );
}
