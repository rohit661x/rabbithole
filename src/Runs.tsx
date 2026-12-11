import { useEffect, useState } from "react";
import type { RunListItem } from "../packages/contracts/src/index.ts";
import { api } from "./api";
import { supabase } from "./data";
import { isActive, OUTCOME_TEXT, STATUS_LABEL } from "./runlogic";

const VIA: Record<string, string> = { web: "Web", api: "API", sdk: "SDK", mcp: "MCP" };
const label = (r: RunListItem) => isActive(r.status) ? STATUS_LABEL[r.status] : r.research_outcome && r.status === "completed" ? OUTCOME_TEXT[r.research_outcome] : STATUS_LABEL[r.status];

// The account's private runs, wherever they were started: here, or by an agent with one of its keys.
export function YourRuns({ onOpen, current }: { onOpen: (id: string) => void; current?: string }) {
  const [runs, setRuns] = useState<RunListItem[] | null>(null);
  useEffect(() => {
    let off = false;
    // Only an existing guest session is used: listing runs never creates an account.
    supabase.auth.getSession().then(async ({ data }) => {
      if (!data.session) return;
      try { const r = await api.listRuns(); if (!off) setRuns(r.runs); } catch { /* the API is not reachable: show nothing */ }
    });
    return () => { off = true; };
  }, []);
  if (!runs?.length) return null;
  return (
    <div className="field" id="runs">
      <h2>Your runs</h2>
      <ul>{runs.slice(0, 6).map((r) => (
        <li key={r.run_id}>
          <button className={r.run_id === current ? "on" : ""} onClick={() => onOpen(r.run_id)}>
            <span>{r.question}</span>
            <em className={isActive(r.status) ? "running" : r.research_outcome === "candidate_passed_checks" ? "survived" : r.status}>{label(r)}<small className="via">{VIA[r.client] ?? r.client}</small></em>
          </button>
        </li>
      ))}</ul>
      <p className="fine">Private to this browser's guest account, including runs your agent started with one of its keys.</p>
    </div>
  );
}
