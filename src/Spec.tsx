import { checkName, type Lab } from "./data";

const index: Record<string, string> = { arxiv: "arXiv", crossref: "Crossref", openalex: "OpenAlex" };

// The spec document. It fills in as the person answers, then becomes the lab's config.
export function Spec({ lab, crumbs, writing, cycles = 3 }: { lab: Lab | null; crumbs: string[]; writing?: boolean; cycles?: number }) {
  return (
    <div className="desk">
      <article className={`spec ${writing ? "writing" : ""} ${lab ? "ready" : ""}`} aria-busy={writing}>
        <p className="spec-tag">{lab ? "Lab spec, version 1" : writing ? "Writing your spec" : "Lab spec, draft"}</p>
        <h2>{lab?.name ?? crumbs[0]}</h2>
        {lab ? <>
          <p className="q">{lab.question}</p>
          <p>{lab.mission}</p>
          {lab.in_scope && <div className="two"><section><h3>In scope</h3><ul>{lab.in_scope.map((x) => <li key={x}>{x}</li>)}</ul></section><section><h3>Out of scope</h3><ul>{lab.out_of_scope!.map((x) => <li key={x}>{x}</li>)}</ul></section></div>}
          <section><h3>The team</h3><dl>{lab.team.map((t) => <div key={t.title}><dt>{t.title}{t.source && <em>{index[t.source]}</em>}</dt><dd>{t.brief}</dd></div>)}</dl></section>
          <section><h3>Checks every idea must pass</h3><ol>{lab.checks.map((c) => <li key={c.name}><b>{checkName(c.name)}.</b> {c.question}</li>)}</ol></section>
          <section><h3>How it learns</h3><p>When every idea fails, the lab works out why, adds rules to its playbook and changes its team. It can never change its own checks. It stops when an idea passes them all, or after {cycles} cycles.</p></section>
        </> : <>
          {crumbs.slice(1).map((c) => <p className="q" key={c}>{c}</p>)}
          {["Scope", "The team", "Checks every idea must pass", "How it learns"].map((h, i) => <section key={h} className="blank"><h3>{h}</h3><i style={{ width: `${88 - i * 9}%` }} /><i style={{ width: `${64 + i * 6}%` }} /></section>)}
        </>}
      </article>
    </div>
  );
}
