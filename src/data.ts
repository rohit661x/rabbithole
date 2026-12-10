import { createClient } from "@supabase/supabase-js";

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
  claim: string; why: string; test: string; verdict: string; reason: string; checked: number;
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
export async function loadFeatured() {
  const { data } = await supabase.from("runs").select().eq("status", "survived").not("lab", "is", null).order("featured", { ascending: false }).order("created_at", { ascending: false }).limit(1);
  return (data?.[0] ?? null) as Run | null;
}
async function call<T>(body: unknown): Promise<T> {
  const r = await fetch(`${url}/functions/v1/dig`, { method: "POST", headers: { "Content-Type": "application/json", apikey: key }, body: JSON.stringify(body) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error ?? "Something went wrong. Try again.");
  return b;
}
export type Turn = { q: string; a: string };
export const narrow = (area: string, turns: Turn[]) => call<{ question: string; options: string[] }>({ action: "narrow", area, turns });
export const writeSpec = (area: string, turns: Turn[]) => call<{ run_id: string }>({ action: "spec", area, turns }).then((b) => b.run_id);
export const nudge = () => call({ action: "nudge" }).catch(() => {});
export const openLab = (run_id: string) => call({ action: "open", run_id });

// Different searches find the same paper, so count each one once.
export const countPapers = (nodes: Node[]) => new Set(nodes.flatMap((n) => (n.role === "tool" ? n.output?.papers ?? [] : []).map((p) => p.url))).size;
