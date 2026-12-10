import { useEffect, useRef, useState } from "react";
import { Rabbit } from "./Hole";
import { narrow, type Turn, writeSpec } from "./data";

const ROUNDS = 2;

export type Draft = { crumbs: string[]; writing: boolean };

// The homepage hands over a topic. Narrow it down twice, then have the spec written.
export function Start({ topic, onDraft, onSpec, onBack }: { topic: string; onDraft: (d: Draft) => void; onSpec: (id: string) => void; onBack: (text?: string, note?: string) => void }) {
  const [area, setArea] = useState(topic);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [ask, setAsk] = useState<{ question: string; options: string[] } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"" | "thinking" | "writing">("thinking");
  const [note, setNote] = useState("");
  const run = useRef(0); // ignore answers that arrive after starting over
  const input = useRef<HTMLInputElement>(null);

  const step = async (a: string, ts: Turn[]) => {
    const me = ++run.current, crumbs = [a, ...ts.map((t) => t.a)];
    setArea(a); setTurns(ts); setText(""); setNote(""); setAsk(null);
    const last = ts.length >= ROUNDS;
    setBusy(last ? "writing" : "thinking"); onDraft({ crumbs, writing: last });
    try {
      if (last) { const id = await writeSpec(a, ts); if (me === run.current) onSpec(id); }
      else { const next = await narrow(a, ts); if (me === run.current) { setAsk(next); setBusy(""); } }
    } catch (e) {
      if (me !== run.current) return;
      if (!ts.length) return onBack(a, (e as Error).message);
      setBusy(""); setNote((e as Error).message);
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
  const field = (placeholder: string, label: string, button: string) => (
    <form onSubmit={submit} className="small">
      <input ref={input} value={text} onChange={(e) => setText(e.target.value)} maxLength={120} aria-label={label} placeholder={placeholder} /><button>{button}</button>
    </form>
  );

  return (
    <div className="ask narrowing">
      <ol className="funnel">{[area, ...turns.map((t) => t.a)].map((c, i) => <li key={i} style={{ marginInline: `${i * 18}px` }}>{c}</li>)}</ol>
      {busy && <span className="digging running"><span className="burrow"><Rabbit /></span></span>}
      <div aria-live="polite">
        {busy === "thinking" && <h1 className="wait">Finding the interesting edges</h1>}
        {busy === "writing" && <><h1 className="wait">Writing your spec</h1><p className="lede">Choosing specialists, paper sources and pass or fail checks made for this field.</p></>}
        {ask && <h1>{ask.question}</h1>}
      </div>
      {ask && <>
        <div className="options">{ask.options.map((o, i) => <button key={o} style={{ animationDelay: `${i * 70}ms` }} onClick={() => step(area, [...turns, { q: ask.question, a: o }])}>{o}</button>)}</div>
        {field("Or say it your way", "Your own answer", "Go")}
      </>}
      {!ask && !busy && <button className="new" onClick={() => step(area, turns)}>Try again</button>}
      <p className="note" role="status">{note}</p>
      <button className="quiet" onClick={restart}>Start over</button>
    </div>
  );
}
