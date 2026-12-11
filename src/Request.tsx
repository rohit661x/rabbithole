import { useEffect, useRef, useState } from "react";
import { LIMITS, SOURCES } from "../packages/contracts/src/index.ts";
import { api, ApiFailure } from "./api";
import { addPhrase, CAPS, type Card, checkCard, CYCLES, money, SOURCE_LABEL, willWont } from "./runlogic";

// A list of scope phrases: each removable, new ones added with Enter or the Add button.
function Phrases({ id, label, hint, items, other, onChange }: { id: string; label: string; hint: string; items: string[]; other: string[]; onChange: (xs: string[]) => void }) {
  const [text, setText] = useState(""), [err, setErr] = useState("");
  const add = () => { const r = addPhrase(items, text, other); setErr(r.error ?? ""); if (!r.error) { onChange(r.list); setText(""); } };
  return (
    <fieldset className="phrases">
      <legend>{label}</legend>
      <p className="hint" id={`${id}-hint`}>{hint}</p>
      {items.length > 0 && <ul className="chips">{items.map((x) => <li key={x}><span>{x}</span><button type="button" aria-label={`Remove "${x}"`} onClick={() => onChange(items.filter((y) => y !== x))}>×</button></li>)}</ul>}
      <div className="adder">
        <input id={id} value={text} maxLength={160} aria-describedby={`${id}-hint`} placeholder="Add a phrase" onChange={(e) => { setText(e.target.value); setErr(""); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
        <button type="button" onClick={add} disabled={!text.trim()}>Add</button>
      </div>
      {err && <p className="field-error" role="alert">{err}</p>}
    </fieldset>
  );
}

// The request card: everything the run will be held to, editable before anything is spent.
export function RequestCard({ initial, labName, onStarted }: { initial: Card; labName?: string; onStarted: (runId: string) => void }) {
  const [card, setCard] = useState(initial);
  const [key, setKey] = useState(() => crypto.randomUUID()); // one per card, reused on retry so a retry cannot start a second run
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const question = useRef<HTMLTextAreaElement>(null);
  const set = <K extends keyof Card>(k: K, v: Card[K]) => { setCard((c) => ({ ...c, [k]: v })); setProblems([]); };
  useEffect(() => { if (!initial.question) question.current?.focus(); }, []);

  const start = async () => {
    const v = checkCard(card);
    if (!v.ok) { setProblems(v.problems); return; }
    setBusy(true); setFailure(null); setProblems([]);
    try { const a = await api.createRun(v.request, key); onStarted(a.run_id); }
    catch (e) {
      const f = e instanceof ApiFailure ? e : new ApiFailure({ code: "internal_error", message: (e as Error).message });
      if (f.code === "invalid_request" || f.code === "unsupported_constraint") setProblems(((f.details.problems as string[]) ?? [f.message]));
      else setFailure(f);
    } finally { setBusy(false); }
  };
  const { will, wont } = willWont(card);
  const len = card.question.trim().length;

  return (
    <article className="spec request" aria-labelledby="request-title">
      <p className="spec-tag">{labName ? `Research request, drafted from your answers` : "Research request"}</p>
      <h2 id="request-title">{labName ?? "Your question"}</h2>

      <label className="block" htmlFor="rq-question">Question</label>
      <textarea id="rq-question" ref={question} className="q-input" rows={3} maxLength={400} value={card.question} placeholder="For example: Why do some songs get stuck in your head, and what makes them stop?" onChange={(e) => set("question", e.target.value)} aria-describedby="rq-count" />
      <p className="hint count-line" id="rq-count">{len < 10 ? `At least 10 characters. ` : ""}{len} of 400</p>

      <label className="block" htmlFor="rq-context">What you already know or cannot change <span className="opt">optional</span></label>
      <textarea id="rq-context" rows={2} maxLength={4000} value={card.context} placeholder="Context that should shape the investigation" onChange={(e) => set("context", e.target.value)} />

      <div className="two">
        <Phrases id="rq-in" label="In scope" hint="Topics the lab should stay within." items={card.in_scope} other={card.out_of_scope} onChange={(xs) => set("in_scope", xs)} />
        <Phrases id="rq-out" label="Out of scope" hint="Topics the lab should leave alone." items={card.out_of_scope} other={card.in_scope} onChange={(xs) => set("out_of_scope", xs)} />
      </div>

      <fieldset className="toggles">
        <legend>Sources</legend>
        <div className="pills">{SOURCES.map((s) => <label key={s} className="pill"><input type="checkbox" checked={card.sources.includes(s)} onChange={(e) => set("sources", e.target.checked ? [...card.sources, s] : card.sources.filter((x) => x !== s))} /><span>{SOURCE_LABEL[s]}</span></label>)}</div>
      </fieldset>

      <div className="limits">
        <div className="fixed">
          <p className="legend-label" id="rq-depth">Evidence depth</p>
          <p className="pill on static" aria-describedby="rq-depth">Abstracts</p>
          <p className="hint">Titles and abstracts only. Full text is not available yet.</p>
        </div>
        <fieldset className="toggles">
          <legend>Spending cap</legend>
          <div className="pills">{CAPS.map((c) => <label key={c} className="pill"><input type="radio" name="rq-cap" checked={card.max_cost_usd === c} onChange={() => set("max_cost_usd", c)} /><span>{money(c)}</span></label>)}</div>
          <p className="hint">An estimate. The run stops before it would pass this. The alpha allows up to {money(LIMITS.max_cost_usd.max)}.</p>
        </fieldset>
        <fieldset className="toggles">
          <legend>Cycles</legend>
          <div className="pills">{CYCLES.map((n) => <label key={n} className="pill"><input type="radio" name="rq-cycles" checked={card.max_cycles === n} onChange={() => set("max_cycles", n)} /><span>{n}</span></label>)}</div>
          <p className="hint">A new cycle, with a revised strategy, runs only if no candidate passed.</p>
        </fieldset>
      </div>

      <label className="switch"><input type="checkbox" checked={card.include_datasets} onChange={(e) => set("include_datasets", e.target.checked)} /><span>Look for open datasets a test could use</span></label>

      <div className="willwont"><p><b>What it will do.</b> {will}</p><p><b>What it won't.</b> {wont}</p></div>

      {problems.length > 0 && <ul className="problems" role="alert">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {failure && <div className="problems" role="alert">
        <p>{failure.message}</p>
        {failure.code === "idempotency_conflict" && <p>This card already started a run with different settings. <button type="button" className="quiet" onClick={() => { setKey(crypto.randomUUID()); setFailure(null); }}>Start it as a new run</button></p>}
        {failure.code === "quota_exceeded" && <p>The alpha allowance for today is used up. Try again tomorrow.</p>}
      </div>}

      <div className="go">
        <button type="button" className="open" onClick={start} disabled={busy}>{busy ? "Starting" : failure?.retryable ? "Try again" : "Start research run"}</button>
        <p className="fine">Private to this browser's guest account. It runs in the background, so you can close the tab once it starts.</p>
      </div>
    </article>
  );
}

// While the narrowing questions run, the request fills in as a draft.
export function RequestDraft({ crumbs, writing }: { crumbs: string[]; writing?: boolean }) {
  return (
    <article className={`spec ${writing ? "writing" : ""}`} aria-busy={writing}>
      <p className="spec-tag">{writing ? "Drafting your request" : "Research request, draft"}</p>
      <h2>{crumbs[0]}</h2>
      {crumbs.slice(1).map((c) => <p className="q" key={c}>{c}</p>)}
      {["Question", "Scope", "Sources and evidence depth", "Spending cap and cycles"].map((h, i) => <section key={h} className="blank"><h3>{h}</h3><i style={{ width: `${88 - i * 9}%` }} /><i style={{ width: `${64 + i * 6}%` }} /></section>)}
    </article>
  );
}
