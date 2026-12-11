import { useEffect, useRef, useState } from "react";
import { Rabbit } from "./Hole";
import { narrow, prepare, type Turn } from "./data";
import type { Prepared } from "./runlogic";

const ROUNDS = 2;

export type Draft = { crumbs: string[]; writing: boolean };

// The homepage hands over a topic. Up to two narrowing questions, both optional, then the
// answers are compiled into a request the visitor can edit before anything is spent.
export function Start({ topic, onDraft, onPrepared, onDirect, onBack }: {
  topic: string; onDraft: (d: Draft) => void; onPrepared: (p: Prepared) => void; onDirect: (seed: string) => void; onBack: (text?: string, note?: string) => void;
}) {
  const [area, setArea] = useState(topic);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [ask, setAsk] = useState<{ question: string; options: string[] } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"" | "thinking" | "writing">("thinking");
  const [note, setNote] = useState("");
  const run = useRef(0); // ignore answers that arrive after starting over
  const input = useRef<HTMLInputElement>(null);
  const drafting = useRef(false); // whether the last attempt was the final "prepare" call

  const step = async (a: string, ts: Turn[], done = ts.length >= ROUNDS) => {
    drafting.current = done;
    const me = ++run.current, crumbs = [a, ...ts.map((t) => t.a)];
    setArea(a); setTurns(ts); setText(""); setNote(""); setAsk(null);
    setBusy(done ? "writing" : "thinking"); onDraft({ crumbs, writing: done });
    try {
      if (done) { const p = await prepare(a, ts); if (me === run.current) onPrepared(p); }
      else { const next = await narrow(a, ts); if (me === run.current) { setAsk(next); setBusy(""); } }
    } catch (e) {
      if (me !== run.current) return;
      if (!ts.length && !done) return onBack(a, (e as Error).message);
      setBusy(""); setNote((e as Error).message);
      onDraft({ crumbs, writing: false });
    }
  };
  const asked = useRef(false);
  useEffect(() => { if (!asked.current) { asked.current = true; step(topic, []); } }, []);
  const restart = () => { run.current++; onBack(); };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (t.length < 3) { setNote("Pick one, or type your own answer."); input.current?.focus(); return; }
    if (ask) step(area, [...turns, { q: ask.question, a: t }]);
  };
  const seed = [area, ...turns.map((t) => t.a)].join(": ");

  return (
    <div className="ask narrowing">
      <ol className="funnel">{[area, ...turns.map((t) => t.a)].map((c, i) => <li key={i} style={{ marginInline: `${i * 18}px` }}>{c}</li>)}</ol>
      {busy && <span className="digging running"><span className="burrow"><Rabbit /></span></span>}
      <div aria-live="polite">
        {busy === "thinking" && <h1 className="wait">Finding the interesting edges</h1>}
        {busy === "writing" && <><h1 className="wait">Drafting your request</h1><p className="lede">Turning your answers into a question, a scope and limits you can edit. Nothing is spent yet.</p></>}
        {ask && <><p className="optional">Optional question {turns.length + 1} of {ROUNDS}</p><h1>{ask.question}</h1></>}
      </div>
      {ask && <>
        <div className="options">{ask.options.map((o, i) => <button key={o} style={{ animationDelay: `${i * 70}ms` }} onClick={() => step(area, [...turns, { q: ask.question, a: o }])}>{o}</button>)}</div>
        <form onSubmit={submit} className="small">
          <input ref={input} value={text} onChange={(e) => setText(e.target.value)} maxLength={120} aria-label="Your own answer" placeholder="Or say it your way" /><button>Go</button>
        </form>
        <button className="quiet skip" onClick={() => step(area, turns, true)}>Skip the questions and draft the request</button>
      </>}
      {!ask && !busy && <div className="retry"><button className="new" onClick={() => step(area, turns, drafting.current)}>Try again</button><button className="quiet" onClick={() => onDirect(seed)}>Write the request myself</button></div>}
      <p className="note" role="status">{note}</p>
      <button className="quiet" onClick={restart}>Start over</button>
    </div>
  );
}
