import { createClient, type Session } from "@supabase/supabase-js";
import saved from "./featured.json";
import type { Prepared } from "./runlogic";

const url = import.meta.env.VITE_SUPABASE_URL as string;
const key = import.meta.env.VITE_SUPABASE_KEY as string;
export const supabase = createClient(url, key);

export type Status = "queued" | "running" | "waiting" | "done" | "killed" | "failed";
export type PaperRef = { title: string; year: number | null; url: string };
// Earlier labs stored this check under a name that promised too much.
export const checkName = (n: string) => (n === "Not already published" ? "No match in our search" : n);
// Said after "Failed:", where the search check would otherwise read backwards.
export const failName = (n: string) => (checkName(n) === "No match in our search" ? "similar work already exists" : checkName(n).toLowerCase());
export type Check = { name: string; pass: boolean; note: string };
export type Lab = { name: string; mission: string; question?: string; in_scope?: string[]; out_of_scope?: string[]; checks: { name: string; question: string }[]; team: { title: string; brief: string; query?: string; source?: string }[]; lessons: string[] };
export type Finding = {
  name?: string; checks?: Check[]; cycle?: number; tried?: number;
  claim: string; why: string; test: string; verdict: string; reason: string; checked: number; datasets?: PaperRef[];
  evidence: (PaperRef & { adds: string })[]; closest: (PaperRef & { difference: string }) | null;
  rivals?: { name: string; claim: string; verdict: string; failed?: string[]; reason: string }[];
};
export type Node = {
  id: string; run_id: string; parent_id: string | null; depth: number; round: number; title: string; brief: string | null;
  role: "director" | "explorer" | "synthesizer" | "skeptic" | "learner" | "tool"; status: Status;
  output: { learned?: string; gap?: string; error?: string; count?: number; papers?: PaperRef[]; candidates?: (Finding & { name: string })[]; verdict?: string; reason?: string; checks?: Check[]; lessons?: string[]; team?: string[] } | null;
  created_at: string; finished_at: string | null;
};
export type Run = {
  id: string; question: string; status: "draft" | "running" | "survived" | "exhausted" | "failed"; round: number;
  lab: Lab | null; version: number; tokens: number; max_cycles: number; finding: Finding | null; error: string | null; featured: boolean; created_at: string; started_at: string | null; finished_at: string | null;
};

const NODE = "id,run_id,parent_id,depth,round,title,brief,role,status,output,created_at,finished_at";
// A dropped request is not a missing lab, so let it throw. 22P02 is a malformed id, which really is missing.
const ok = <T,>({ data, error }: { data: T; error: { code?: string; message: string } | null }) => { if (error && error.code !== "22P02") throw new Error(error.message); return data; };
export const loadNodes = async (id: string) => (ok(await supabase.from("nodes").select(NODE).eq("run_id", id).order("created_at")) ?? []) as unknown as Node[];
export const loadRun = async (id: string) => ok(await supabase.from("runs").select().eq("id", id).maybeSingle()) as Run | null;
export const loadRecent = async () => ((await supabase.from("runs").select("id,question,status,version").in("status", ["running", "survived", "exhausted"]).not("lab", "is", null).order("created_at", { ascending: false }).limit(12)).data ?? []) as unknown as Run[];
export async function loadMine() {
  try {
    if (!(await supabase.auth.getSession()).data.session) return [];
    const { data } = await supabase.from("my_labs").select("runs(id,question,status,version)").order("created_at", { ascending: false }).limit(6);
    return ((data ?? []) as unknown as { runs: Run | null }[]).flatMap((m) => m.runs ?? []);
  } catch { return []; }
}
// A real finished run, saved with the page so the homepage replay starts at once instead of waiting on the database.
export const featured = saved as unknown as { run: Run; nodes: Node[] };
// A silent account, made only when a run is started or a key is created: one room shares an address, and sign-ups are limited.
let joining: Promise<Session | null> | null = null;
async function join() {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (data.session || error) return data.session; // a failed refresh must not replace an existing account
    return (await supabase.auth.signInAnonymously()).data.session;
  } catch { return null; } finally { joining = null; }
}
// Give up waiting after 3 seconds, but keep the same sign-in going so a retry cannot make a second account.
export const ensureUser = () => Promise.race([joining ??= join(), new Promise<null>((done) => setTimeout(done, 3000, null))]);
async function call<T>(body: unknown, token?: string): Promise<T> {
  const r = await fetch(`${url}/functions/v1/dig`, { method: "POST", headers: { "Content-Type": "application/json", apikey: key, ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error ?? "Something went wrong. Try again.");
  return b;
}
export type Turn = { q: string; a: string };
export const narrow = (area: string, turns: Turn[]) => call<{ question: string; options: string[] }>({ action: "narrow", area, turns });
// Compile the topic and any narrowing answers into a draft research request the visitor can edit.
export const prepare = (area: string, turns: Turn[]) => call<Prepared>({ action: "prepare", area, turns });
export const nudge = () => call({ action: "nudge" }).catch(() => {});
export const openLab = (run_id: string) => call({ action: "open", run_id });

// Different searches find the same paper, so count each one once.
export const countPapers = (nodes: Node[]) => new Set(nodes.flatMap((n) => (n.role === "tool" && n.title !== "DataCite" ? n.output?.papers ?? [] : []).map((p) => p.url))).size;
