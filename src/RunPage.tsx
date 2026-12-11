import { useCallback, useEffect, useRef, useState } from "react";
import { type Candidate, type EventPage, isTerminal, type ProposedTest, renderReportMarkdown, type Report, type RunEvent, type RunView, type UsageSnapshot } from "../packages/contracts/src/index.ts";
import { api, ApiFailure, type Result } from "./api";
import { Rabbit } from "./Hole";
import {
  CANDIDATE_STATUS, candidateGroups, elapsed, failedSearches, focusCandidate, isActive, lastWorkingPhase, MARK, mergeEvents, money,
  OUTCOME_TEXT, progress, SOURCE_LABEL, soFar, STATUS_LABEL, statusDetail, stopReasonText, tally, uncertainty,
} from "./runlogic";
import "./run.css";

/* ---------- Where the run comes from: the API, or local fixture data ---------- */

type Source = { getRun(): Promise<RunView>; events(after: number): Promise<EventPage>; result(): Promise<Result>; cancel(): Promise<RunView>; fixture: boolean };

const apiSource = (id: string): Source => ({ getRun: () => api.getRun(id), events: (a) => api.events(id, a), result: () => api.result(id), cancel: () => api.cancel(id), fixture: false });

async function fixtureSource(id: string): Promise<Source> {
  const { fixture, isFixture } = await import("./fixtures");
  if (!isFixture(id)) throw new ApiFailure({ code: "not_found", message: "No such fixture.", status: 404 });
  let cur = fixture(id), cancelling = false;
  const wait = <T,>(x: T) => new Promise<T>((done) => setTimeout(done, 120, x));
  return {
    fixture: true,
    getRun: () => {
      if (cancelling) { cancelling = false; cur = fixture("fixture-cancelled"); cur.run = { ...cur.run, run_id: id }; }
      return wait(cur.run);
    },
    events: (after) => wait({ events: cur.events.filter((e) => e.id > after), next_cursor: Math.max(after, ...cur.events.map((e) => e.id)), done: isTerminal(cur.run.status) }),
    result: () => wait(cur.report ? { ready: true as const, report: cur.report, current_usage: cur.run.usage } : { ready: false as const, poll_after_seconds: 3 }),
    cancel: () => { if (!isActive(cur.run.status)) return wait(cur.run); cancelling = true; return wait({ ...cur.run, status: "cancelling" as const, poll_after_seconds: 1 }); },
  };
}

const FIXTURES_ON = import.meta.env.DEV || import.meta.env.VITE_RH_FIXTURES === "1";
export const wantsFixture = (id: string) => FIXTURES_ON && id.startsWith("fixture");

type Data = { run: RunView | null; report: Report | null; usage: UsageSnapshot | null; events: RunEvent[]; missing: boolean; noReport: boolean; trouble: string };

// Poll the run and its events while it is active; fetch the report once it is terminal; then stop.
function useRun(id: string) {
  const empty: Data = { run: null, report: null, usage: null, events: [], missing: false, noReport: false, trouble: "" };
  const [d, setD] = useState<Data>(empty);
  const [src, setSrc] = useState<Source | null>(null);
  const kick = useRef<() => void>(() => {});
  useEffect(() => {
    let off = false, timer = 0, cursor = 0, haveReport = false, fails = 0;
    setD(empty);
    const later = (s: number) => { clearTimeout(timer); if (!off) timer = window.setTimeout(tick, Math.max(1, s) * 1000 * (document.hidden ? 3 : 1)); };
    let source: Source;
    async function tick() {
      try {
        const run = await source.getRun();
        if (off) return;
        setD((x) => ({ ...x, run, trouble: "" }));
        for (let pages = 0; pages < 5; pages++) {
          const page = await source.events(cursor);
          if (off) return;
          cursor = Math.max(cursor, page.next_cursor);
          if (page.events.length) setD((x) => ({ ...x, events: mergeEvents(x.events, page.events) }));
          if (!page.events.length || page.done) break;
        }
        fails = 0;
        if (!isTerminal(run.status)) return later(run.poll_after_seconds ?? 3);
        if (run.report_completeness !== "none" && !haveReport) {
          const r = await source.result();
          if (off) return;
          if (!r.ready) return r.poll_after_seconds === null ? setD((x) => ({ ...x, noReport: true })) : later(r.poll_after_seconds);
          haveReport = true;
          setD((x) => ({ ...x, report: r.report, usage: r.current_usage }));
        }
      } catch (e) {
        if (off) return;
        const f = e instanceof ApiFailure ? e : null;
        if (f && (f.code === "not_found" || f.code === "unauthorized")) return setD((x) => ({ ...x, missing: true }));
        fails++;
        setD((x) => ({ ...x, trouble: f?.message ?? "Lost touch with the lab. Retrying." }));
        later(Math.min(60, 5 * 2 ** Math.min(fails, 4)));
      }
    }
    (wantsFixture(id) ? fixtureSource(id) : Promise.resolve(apiSource(id))).then((s) => { if (off) return; source = s; setSrc(s); kick.current = () => later(0.3); tick(); })
      .catch(() => setD((x) => ({ ...x, missing: true })));
    return () => { off = true; clearTimeout(timer); };
  }, [id]);
  return { ...d, source: src, kick: useCallback(() => kick.current(), []) };
}

/* ---------- Small parts ---------- */

const when = (s: string) => new Date(s).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const CLIENT: Record<string, string> = { web: "on the web", api: "through the API", sdk: "through the SDK", mcp: "by an agent over MCP" };

function Cite({ id, report }: { id: string | null | undefined; report: Report }) {
  const s = report.sources.find((x) => x.id === id);
  if (!s) return <span className="none">none located</span>;
  return <a className="cite" href={`#src-${s.id}`} title={s.title}>{s.id}</a>;
}

function Mark({ result }: { result: "pass" | "fail" | "unknown" }) {
  const m = MARK[result];
  return <span className={`verdict ${result}`}><i aria-hidden="true">{m.symbol}</i>{m.word}</span>;
}

function Download({ name, type, body, children }: { name: string; type: string; body: () => string; children: string }) {
  const save = () => {
    const url = URL.createObjectURL(new Blob([body()], { type }));
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <button type="button" className="ghost" onClick={save}>{children}</button>;
}

function Steps({ run, events }: { run: RunView; events: RunEvent[] }) {
  const steps = progress(run, lastWorkingPhase(events));
  const word = { done: "done", now: "in progress", todo: "not started", skipped: "not needed", halted: "stopped here" };
  return (
    <div className="strip-wrap">
      <ol className="strip" aria-label="Research phases">
        {steps.map((s) => <li key={s.phase} className={s.state}><b>{s.label}</b><span className="sr">, {word[s.state]}</span></li>)}
      </ol>
      <p className="cycle-note">Cycle {run.cycle} of {run.limits.max_cycles}</p>
    </div>
  );
}

function Cancel({ run, source, onDone }: { run: RunView; source: Source; onDone: (r: RunView) => void }) {
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (asking) yes.current?.focus(); }, [asking]);
  if (run.status === "cancelling") return <p className="cancel-note">Cancelling. No new paid work will start.</p>;
  if (!asking) return <button type="button" className="ghost danger" onClick={() => setAsking(true)}>Cancel run</button>;
  const go = async () => {
    setBusy(true); setErr("");
    try { onDone(await source.cancel()); setAsking(false); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="confirm" role="group" aria-label="Confirm cancellation">
      <p>Stop this run? No new paid work starts after this; calls already in flight may still be charged. A partial report is kept if there is useful evidence.</p>
      <div><button ref={yes} type="button" className="danger-solid" onClick={go} disabled={busy}>{busy ? "Cancelling" : "Yes, cancel the run"}</button><button type="button" className="ghost" onClick={() => setAsking(false)}>Keep it running</button></div>
      {err && <p className="field-error" role="alert">{err}</p>}
    </div>
  );
}

function TestBody({ t, report }: { t: ProposedTest; report: Report }) {
  const items = (xs: string[], none: string) => xs.length ? <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul> : <p className="none">{none}</p>;
  return (
    <>
      <p className="test-summary">{t.summary}</p>
      <dl className="test-grid">
        <div><dt>Baseline or control</dt><dd>{t.baseline ?? <span className="none">Not specified</span>}</dd></div>
        <div><dt>What to measure</dt><dd>{items(t.measurements, "Not specified")}</dd></div>
        <div><dt>Confounds to rule out</dt><dd>{items(t.confounds, "None listed")}</dd></div>
        <div><dt>It would be wrong if</dt><dd>{t.falsification ?? <span className="none">Not specified</span>}</dd></div>
        {t.missing.length > 0 && <div className="missing"><dt>Could not be specified</dt><dd>{items(t.missing, "")}</dd></div>}
        {t.datasets.length > 0 && <div><dt>Possible open data</dt><dd>{t.datasets.map((d) => <Cite key={d} id={d} report={report} />)}</dd></div>}
      </dl>
      <details className="setup"><summary>Full setup</summary><p>{t.setup}</p></details>
    </>
  );
}

function CandidateCard({ c, report, open }: { c: Candidate; report: Report; open: boolean }) {
  const crit = new Map(report.review_contract.criteria.map((k) => [k.id, k]));
  const t = tally(c), rec = c.id === report.assessment.recommended_candidate_id;
  const firstBad = c.review.find((x) => x.result === "fail") ?? c.review.find((x) => x.result === "unknown");
  const body = (
    <>
      <p className="rationale">{c.rationale}</p>
      {c.mechanism && <p className="rationale"><b>Proposed mechanism.</b> {c.mechanism}</p>}
      {c.review.length > 0 ? (
        <ul className="review" aria-label={`Review of ${c.name}`}>
          {c.review.map((x) => (
            <li key={x.criterion_id} className={x.result}>
              <Mark result={x.result} />
              <div><b>{crit.get(x.criterion_id)?.name ?? x.criterion_id}</b> <span className="kid">{x.criterion_id}</span><p>{x.note} {x.evidence.map((l) => <Cite key={l.source_id + l.stance} id={l.source_id} report={report} />)}</p></div>
            </li>
          ))}
        </ul>
      ) : <p className="none">Not reviewed: the run stopped before this candidate was reviewed.</p>}
      {c.prior_work && <div className="prior"><h4>Closest prior work located</h4><p><Cite id={c.prior_work.closest_source_id} report={report} /> {report.sources.find((s) => s.id === c.prior_work!.closest_source_id)?.title} {c.prior_work.what_it_shows}</p>{c.prior_work.difference && <p><b>Difference claimed:</b> {c.prior_work.difference}</p>}</div>}
      {c.counterevidence.length > 0 && <div className="counter"><h4>Counterevidence and open questions</h4><ul>{c.counterevidence.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      {c.supporting.length > 0 && <details className="links"><summary>Evidence linked to this candidate ({c.supporting.length})</summary><ul>{c.supporting.map((l) => <li key={l.source_id + l.reason}><Cite id={l.source_id} report={report} /> <em>{l.stance}</em> {l.reason}</li>)}</ul></details>}
      {c.proposed_test && !rec && <details className="links"><summary>Its proposed test, not run</summary><TestBody t={c.proposed_test} report={report} /></details>}
    </>
  );
  return (
    <article className={`cand ${c.status}`} id={`cand-${c.id}`}>
      <header>
        <p className="cand-meta"><span className="cid">{c.id}</span><span className={`badge ${c.status}`}>{CANDIDATE_STATUS[c.status]}</span>{rec && <span className="badge rec">Recommended to test</span>}</p>
        <h3>{c.name}</h3>
        <p className="hyp">{c.hypothesis}</p>
        {c.review.length > 0 && <p className="tally"><span>{t.pass} pass</span>{t.fail > 0 && <span className="f">{t.fail} fail</span>}{t.unknown > 0 && <span className="u">{t.unknown} unknown</span>}</p>}
      </header>
      {open ? body : <>
        {firstBad && <p className="fell"><Mark result={firstBad.result} /> <span><b>{crit.get(firstBad.criterion_id)?.name}:</b> {firstBad.note}</span></p>}
        <details className="more"><summary>Full review of {c.name}</summary>{body}</details>
      </>}
    </article>
  );
}

/* ---------- The page ---------- */

export function RunPage({ id, onHome, onNewRequest }: { id: string; onHome: () => void; onNewRequest: (seed: string) => void }) {
  const { run: polled, report, usage, events, missing, noReport, trouble, source, kick } = useRun(id);
  const [override, setOverride] = useState<RunView | null>(null);
  const [copied, setCopied] = useState("");
  useEffect(() => setOverride(null), [polled]);
  const run = override ?? polled;
  const fixture = !!source?.fixture;

  const header = (
    <header className="rp-top">
      <button className="brand" onClick={onHome}><Rabbit />Rabbithole</button>
      <nav><a href="/#runs" onClick={(e) => { e.preventDefault(); onHome(); setTimeout(() => document.getElementById("runs")?.scrollIntoView(), 50); }}>Your runs</a><a href="/#agents">Connect your agent</a></nav>
    </header>
  );

  if (missing) return (
    <main className="runpage">{header}
      <section className="rp-head"><div className="rp-in"><h1>This run is private to the account that started it.</h1><p className="lede">If you started it, open it in the browser you used, or through the API key of that account. Runs are never public.</p><button className="open" onClick={onHome}>Back to Rabbithole</button></div></section>
    </main>
  );
  if (!run) return (
    <main className="runpage">{header}
      <section className="rp-head"><div className="rp-in"><p className="waking" role="status"><span className="digging running"><span className="burrow"><Rabbit /></span></span>Opening the run</p>{trouble && <p className="trouble">{trouble}</p>}</div></section>
    </main>
  );

  const active = isActive(run.status);
  const link = run.links.web?.startsWith("http") ? run.links.web : `${location.origin}/?run=${encodeURIComponent(run.run_id)}`;
  const copy = async () => { try { await navigator.clipboard.writeText(link); setCopied("Link copied. Only this account can open it."); } catch { setCopied(link); } };
  const so = soFar(events);
  const focus = report ? focusCandidate(report) : null;
  const shownUsage = usage ?? report?.execution.usage_at_publication ?? run.usage;
  const failed = report ? failedSearches(report) : [];
  const unc = report ? uncertainty(report) : [];
  const start = run.started_at ?? run.created_at;

  return (
    <main className="runpage">
      {header}
      {fixture && <p className="fixture-banner">Fixture data: a report derived from a legacy public demo lab, rendered without any network calls. Development only.</p>}

      {/* 1. Status and meaningful phase */}
      <section className={`rp-head ${run.status}`} aria-labelledby="rp-q">
        <div className="rp-in">
          <p className="kicker">Private research run, started {CLIENT[run.client] ?? `from ${run.client}`} on {when(run.created_at)}</p>
          <h1 id="rp-q">{run.question}</h1>
          <p className="status-line" role="status" aria-live="polite"><span className={`pill-status ${run.status}`}>{STATUS_LABEL[run.status]}</span>{statusDetail(run)}</p>
          <Steps run={run} events={events} />
          <p className="meta">
            <span>Estimated cost {money(shownUsage.estimated_cost_usd)} of {money(run.limits.max_cost_usd)} cap</span>
            <span>{shownUsage.searches} searches</span>
            <span>{active ? "Running for" : "Took"} {elapsed(start, run.finished_at ?? new Date().toISOString())}</span>
          </p>
          <div className="actions">
            {active && source && <Cancel run={run} source={source} onDone={(r) => { setOverride(r); kick(); }} />}
            {report && <Download name={`rabbithole-${run.run_id}.json`} type="application/json" body={() => JSON.stringify(report, null, 2)}>Download JSON</Download>}
            {report && <Download name={`rabbithole-${run.run_id}.md`} type="text/markdown" body={() => renderReportMarkdown(report)}>Download Markdown</Download>}
            <button type="button" className="ghost" onClick={copy}>Copy link</button>
            <span className="copied" role="status">{copied}</span>
          </div>
          {trouble && <p className="trouble" role="status">{trouble}</p>}
        </div>
      </section>

      <div className="rp-body">
        {/* 2. Assessment or best partial result */}
        <section className="assess" aria-labelledby="rp-assess">
          {report ? <>
            <p className={`stamp ${report.assessment.outcome}`}>{OUTCOME_TEXT[report.assessment.outcome]}{report.execution.completeness === "partial" && " (partial report)"}</p>
            <h2 id="rp-assess" className="sr">Assessment</h2>
            {focus && <p className="claim">{focus.hypothesis}</p>}
            <p className="summary">{report.assessment.summary}</p>
            <p className="next"><b>Next action.</b> {report.assessment.next_action}</p>
            {report.question.interpreted !== report.question.original && <p className="interp">Interpreted as: “{report.question.interpreted}”</p>}
            {(report.question.in_scope.length > 0 || report.question.out_of_scope.length > 0) && <p className="interp">{report.question.in_scope.length > 0 && <>In scope: {report.question.in_scope.join("; ")}. </>}{report.question.out_of_scope.length > 0 && <>Out of scope: {report.question.out_of_scope.join("; ")}.</>}</p>}
          </> : active ? <>
            <p className="stamp pending">No assessment yet</p>
            <h2 id="rp-assess" className="sr">Assessment</h2>
            <p className="summary">{run.summary ?? "The lab is working. The report appears here when the run finishes."}</p>
            <ul className="sofar" aria-label="So far">
              <li><b>{so.searches}</b> searches{so.failed > 0 && `, ${so.failed} failed`}</li>
              <li><b>{so.proposed}</b> candidates proposed</li>
              <li><b>{so.reviewed}</b> reviewed, {so.passed} passed</li>
              <li><b>{so.revisions}</b> strategy revisions</li>
            </ul>
            <p className="fine">It runs in the background. You can close this tab; the run stays under Your runs.</p>
          </> : <>
            <p className="stamp none">{run.report_completeness === "none" || noReport ? "No report" : "Loading the report"}</p>
            <h2 id="rp-assess" className="sr">Assessment</h2>
            <p className="summary">{run.summary ?? stopReasonText(run.stop_reason, run.status)}</p>
            {run.stop_reason === "needs_clarification" && run.clarification && <div className="clarify"><h3>The lab needs to know</h3><ul>{run.clarification.questions.map((q) => <li key={q}>{q}</li>)}</ul><button className="open" onClick={() => onNewRequest(run.question)}>Write a clearer request</button></div>}
          </>}
        </section>

        {report && <>
          {/* 3. Candidates */}
          <section className="cands" aria-labelledby="rp-cands">
            <h2 id="rp-cands">Candidates</h2>
            <p className="say">{report.candidates.length} competing hypotheses across {report.execution.cycles_run} {report.execution.cycles_run === 1 ? "cycle" : "cycles"}, each checked against criteria fixed before any idea was reviewed. Passing means it cleared these AI review checks against the abstracts inspected in this run. It is not proof, and not a claim that nobody has had the idea.</p>
            <ol className="criteria">{report.review_contract.criteria.map((k) => <li key={k.id}><span className="kid">{k.id}</span><b>{k.name}</b><span>{k.question}</span></li>)}</ol>
            <p className="legend"><Mark result="pass" /> passed the check <Mark result="fail" /> failed it <Mark result="unknown" /> could not be assessed, never counted as a pass</p>
            {candidateGroups(report).map((g) => (
              <div key={g.key} className="group"><h3 className="group-title">{g.title}</h3>{g.items.map((c) => <CandidateCard key={c.id} c={c} report={report} open={c.status === "passed_checks"} />)}</div>
            ))}
          </section>

          {/* 4. Proposed test and unresolved uncertainty */}
          <section className="test" aria-labelledby="rp-test">
            <h2 id="rp-test">Proposed test <span className="notrun">Not run</span></h2>
            {focus?.proposed_test ? <>
              <p className="say">For {focus.name} ({focus.id}). This is a proposal: nothing in this run performed an experiment.</p>
              <TestBody t={focus.proposed_test} report={report} />
            </> : <p className="say">No candidate passed review, so there is no recommended test. Each candidate's own proposal is in its full review above.</p>}
            {unc.length > 0 && <><h3>Unresolved uncertainty</h3><ul className="unc">{unc.map((u) => <li key={u}>{u}</li>)}</ul></>}
          </section>

          {/* 5. Coverage, usage, limitations, stop reason */}
          <section className="facts" aria-label="Coverage, usage, limitations and stop reason">
            <div className="fact">
              <h2>Coverage</h2>
              <p>Evidence depth: <b>Abstracts</b>. {report.coverage.sources_inspected} sources inspected.</p>
              <table className="prov"><thead><tr><th scope="col">Source</th><th scope="col">Searches</th><th scope="col">Failed</th><th scope="col">Results</th></tr></thead>
                <tbody>{report.coverage.providers.map((p) => <tr key={p.provider}><th scope="row">{p.provider === "datacite" ? "DataCite" : SOURCE_LABEL[p.provider]}</th><td>{p.searches}</td><td className={p.failed ? "bad" : ""}>{p.failed}</td><td>{p.results}</td></tr>)}</tbody></table>
              {failed.length ? <><h3>Failed searches</h3><ul className="failed">{failed.map((q) => <li key={q.at + q.query}>{q.provider}: “{q.query}”</li>)}</ul><p className="fine">A failed search is different from a search that found nothing. Coverage is narrower than planned.</p></> : <p className="fine">No searches failed.</p>}
              <details><summary>All {report.coverage.queries.length} queries</summary><ul className="queries">{report.coverage.queries.map((q) => <li key={q.at + q.query + q.provider}><em>{q.provider}</em> {q.query} <span>{q.ok ? `${q.results} results` : "failed"}</span></li>)}</ul></details>
            </div>
            <div className="fact">
              <h2>Usage</h2>
              <p className="big">{money(shownUsage.estimated_cost_usd)} <span>estimated, of a {money(run.limits.max_cost_usd)} cap</span></p>
              <p className="fine">An estimate from price table {shownUsage.price_version}, {shownUsage.reconciliation === "settled" ? "settled" : "still being reconciled"}. {Number(shownUsage.reserved_cost_usd) > 0 && `${money(shownUsage.reserved_cost_usd)} is reserved for calls whose final cost is not known yet.`}</p>
              <dl className="nums"><div><dt>Model calls</dt><dd>{shownUsage.model_calls}</dd></div><div><dt>Searches</dt><dd>{shownUsage.searches}</dd></div><div><dt>Tokens</dt><dd>{Math.round((shownUsage.input_tokens + shownUsage.output_tokens) / 1000)}k</dd></div></dl>
            </div>
            <div className="fact">
              <h2>Why it stopped</h2>
              <p>{stopReasonText(report.execution.stop_reason, report.execution.status)}</p>
              <p className="fine">{report.execution.completeness === "full" ? "Full report: the requested, bounded assessment finished. That does not mean the literature search was exhaustive." : report.execution.completeness === "partial" ? "Partial report: what the run had established before it stopped." : "No report."} {report.execution.cycles_run} {report.execution.cycles_run === 1 ? "cycle" : "cycles"} ran.</p>
            </div>
            <div className="fact">
              <h2>Limitations</h2>
              <ul className="lims">{report.limitations.map((l) => <li key={l}>{l}</li>)}</ul>
            </div>
          </section>

          <section className="sources" aria-labelledby="rp-src">
            <h2 id="rp-src">Sources cited</h2>
            <ol>{report.sources.map((s) => <li key={s.id} id={`src-${s.id}`}><span className="kid">{s.id}</span><span><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a>{s.year && ` (${s.year})`}</span> <em>{s.provider === "datacite" ? "DataCite" : SOURCE_LABEL[s.provider]}, {s.kind}, {s.access === "full_text" ? "full text" : s.access} inspected</em></li>)}</ol>
          </section>

          {/* 6. Strategy history */}
          <details className="history">
            <summary>How the strategy changed ({report.strategy_history.length} {report.strategy_history.length === 1 ? "version" : "versions"})</summary>
            <p className="say">The lab revised its research strategy within fixed review criteria: it could change its team, queries and rules, never the checks above.</p>
            {report.strategy_history.map((v) => (
              <div key={v.version} className="version">
                <h3>Version {v.version}</h3>
                {v.reason && <p className="reason">{v.reason}</p>}
                <ul className="team">{v.team.map((t) => <li key={t.title}><b>{t.title}</b> <em>{SOURCE_LABEL[t.source]}: “{t.query}”</em><span>{t.brief}</span></li>)}</ul>
                {v.lessons.length > 0 && <><h4>Rules it wrote for itself</h4><ul className="rules">{v.lessons.map((l) => <li key={l}>{l}</li>)}</ul><p className="fine">Later candidates were reviewed under these rules; that does not show the rules caused their outcomes.</p></>}
              </div>
            ))}
          </details>
        </>}

        {/* 6. Activity */}
        <details className="activity" open={active}>
          <summary>Activity ({events.length} events)</summary>
          {events.length ? <ol className="feed-list">{[...events].reverse().map((e) => <li key={e.id} className={e.type.replace(".", "-")}><time dateTime={e.at}>+{elapsed(start, e.at)}</time><span>{e.message}</span><em>{e.phase === "finished" ? "finished" : `${e.phase}, cycle ${e.cycle}`}</em></li>)}</ol> : <p className="fine">No activity yet.</p>}
        </details>

        {report && <footer className="prov-foot">Run {report.run_id}, report revision {report.revision}, {when(report.generated_at)}. {report.provenance.engine}, prompts {report.provenance.prompt_version}, review contract {report.provenance.contract_hash.slice(0, 12)}.</footer>}
      </div>
    </main>
  );
}
