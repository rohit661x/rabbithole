import { useEffect, useRef, useState } from "react";
import { MCP_TOOLS } from "../packages/contracts/src/index.ts";
import { AGENT_ACCESS, api, API_BASE, type ApiKey, ApiFailure, type NewApiKey } from "./api";
import { supabase } from "./data";
import { ALPHA_LIMITS, snippets } from "./runlogic";

const TOOL_SAYS: Record<string, string> = {
  rabbithole_start_research: "Start a bounded investigation",
  rabbithole_get_run: "Check progress, limits and spend",
  rabbithole_get_result: "Get the report and its sources",
  rabbithole_cancel_run: "Stop a run",
};

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 2000); } catch { setDone(false); } };
  return <button type="button" className="copy" onClick={copy} aria-label={label}>{done ? "Copied" : "Copy"}</button>;
}

const TABS = [["claude", "Claude Code"], ["json", "MCP config"], ["curl", "curl"], ["sdk", "TypeScript SDK"]] as const;
const TAB_NOTE: Record<(typeof TABS)[number][0], string> = {
  claude: "Run this in a terminal. Claude Code then has the four tools below.",
  json: "For MCP clients that support remote HTTP servers with custom headers.",
  curl: "Start a run, poll it, then fetch the report. Reuse the same Idempotency-Key when you retry.",
  sdk: "The SDK is in development; names may change before it is published.",
};

function Keys({ fresh, onCreated }: { fresh: NewApiKey | null; onCreated: (k: NewApiKey) => void }) {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [name, setName] = useState("My agent");
  const [busy, setBusy] = useState(false), [note, setNote] = useState("");
  const [revoking, setRevoking] = useState<string | null>(null);
  const load = async () => { try { setKeys(await api.listKeys()); } catch { /* no account yet, or the API is not reachable */ } };
  useEffect(() => { supabase.auth.getSession().then(({ data }) => { if (data.session) load(); }); }, []);
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setNote("");
    try { const k = await api.createKey(name.trim() || "My agent"); onCreated(k); setKeys((ks) => [{ id: k.id, prefix: k.prefix, name: k.name, created_at: k.created_at, last_used_at: null, revoked_at: null }, ...ks.filter((x) => x.id !== k.id)]); }
    catch (err) { setNote(err instanceof ApiFailure ? err.message : "Could not create a key. Try again."); }
    finally { setBusy(false); }
  };
  const revoke = async (id: string) => {
    setNote("");
    try { await api.revokeKey(id); setKeys((ks) => ks.filter((k) => k.id !== id)); setRevoking(null); setNote("Key revoked. Agents using it lose access now."); }
    catch (err) { setNote(err instanceof ApiFailure ? err.message : "Could not revoke the key. Try again."); }
  };
  return (
    <div className="keys">
      <h3>1. Create an API key</h3>
      <form className="key-form" onSubmit={create}>
        <label htmlFor="key-name">Key name</label>
        <input id="key-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        <button disabled={busy}>{busy ? "Creating" : "Create key"}</button>
      </form>
      {fresh && (
        <div className="fresh" role="status">
          <p className="warn"><b>Copy this key now.</b> It is shown once. After you leave this page only its prefix is visible, and nobody can recover it.</p>
          <div className="secret"><code>{fresh.key}</code><Copy text={fresh.key} label="Copy the API key" /></div>
        </div>
      )}
      {keys.length > 0 && (
        <ul className="key-list" aria-label="Your API keys">
          {keys.map((k) => (
            <li key={k.id}>
              <div><b>{k.name}</b><code>{k.prefix}…</code><span>Created {new Date(k.created_at).toLocaleDateString()}{k.last_used_at ? `, last used ${new Date(k.last_used_at).toLocaleDateString()}` : ""}</span></div>
              {revoking === k.id
                ? <span className="confirm-inline"><span>Revoke it? Agents using it stop working.</span><button type="button" className="danger-solid" onClick={() => revoke(k.id)}>Revoke</button><button type="button" className="ghost" onClick={() => setRevoking(null)}>Keep</button></span>
                : <button type="button" className="ghost" onClick={() => setRevoking(k.id)}>Revoke</button>}
            </li>
          ))}
        </ul>
      )}
      <p className="note" role="status">{note}</p>
      <p className="fine">Keys belong to this browser's guest account. If you clear this site's data you lose the account, so revoke keys you no longer use.</p>
    </div>
  );
}

export function Connect() {
  const [fresh, setFresh] = useState<NewApiKey | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("claude");
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const s = snippets(API_BASE, fresh?.key ?? null);
  const tools = <ul className="tools-planned" aria-label={AGENT_ACCESS === "alpha" ? "MCP tools" : "Planned MCP tools"}>{MCP_TOOLS.map((t) => <li key={t.name}><code>{t.name}</code><span>{TOOL_SAYS[t.name] ?? t.title}</span></li>)}</ul>;

  if (AGENT_ACCESS !== "alpha") return (
    <div className="agents">
      <div>
        <p className="soon">Coming soon</p>
        <h2>Connect your agent</h2>
        <p>Your agent sends a question, its scope and a budget. Rabbithole runs the whole investigation and returns one structured report: the competing hypotheses, what passed review and what failed, the papers behind each judgement, what is still uncertain, and what to test next.</p>
        <p className="fine">An HTTP API, a TypeScript SDK and an MCP server are in development. Every run will be private to your account, capped by your budget and cancellable. Today you can try the same research process on this page.</p>
      </div>
      {tools}
    </div>
  );

  const keyNav = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    const j = (i + d + TABS.length) % TABS.length;
    setTab(TABS[j][0]); tabs.current[j]?.focus();
  };
  return (
    <div className="agents live">
      <div className="agents-intro">
        <p className="soon alpha">Alpha</p>
        <h2>Connect your agent</h2>
        <p>Your agent sends a question, its scope and a budget. Rabbithole runs the whole investigation and returns one structured report: the competing hypotheses, what passed review and what failed, the papers behind each judgement, what is still uncertain, and what to test next.</p>
        {tools}
        <ul className="alpha-limits" aria-label="Alpha limits">{ALPHA_LIMITS.map((l) => <li key={l}>{l}</li>)}</ul>
      </div>
      <div className="agents-setup">
        <Keys fresh={fresh} onCreated={setFresh} />
        <div className="snips">
          <h3>2. Add Rabbithole to your agent</h3>
          <div className="snip-tabs" role="tablist" aria-label="Setup instructions">
            {TABS.map(([k, label], i) => <button key={k} ref={(el) => { tabs.current[i] = el; }} role="tab" id={`tab-${k}`} aria-controls="snip-panel" aria-selected={tab === k} tabIndex={tab === k ? 0 : -1} onClick={() => setTab(k)} onKeyDown={(e) => keyNav(e, i)}>{label}</button>)}
          </div>
          <div className="snip" role="tabpanel" id="snip-panel" aria-labelledby={`tab-${tab}`}>
            <p className="fine">{TAB_NOTE[tab]}{!fresh && " Create a key first, or replace YOUR_API_KEY yourself."}</p>
            <div className="code"><pre tabIndex={0}><code>{s[tab]}</code></pre><Copy text={s[tab]} label={`Copy the ${TABS.find((t) => t[0] === tab)![1]} snippet`} /></div>
          </div>
        </div>
      </div>
    </div>
  );
}
