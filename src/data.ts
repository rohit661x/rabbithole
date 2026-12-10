import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL as string;
const key = import.meta.env.VITE_SUPABASE_KEY as string;
export const supabase = createClient(url, key);

export type Status = "queued" | "running" | "waiting" | "done" | "killed" | "failed";
export type PaperRef = { title: string; year: number | null; url: string };
export type Check = { name: string; pass: boolean; note: string };
export type Lab = { name: string; mission: string; checks: { name: string; question: string }[]; team: { title: string; brief: string }[]; lessons: string[] };
export type Finding = {
  name?: string; checks?: Check[]; cycle?: number; tried?: number;
  claim: string; why: string; test: string; verdict: string; reason: string; checked: number;
  evidence: (PaperRef & { adds: string })[]; closest: (PaperRef & { difference: string }) | null;
  rivals?: { name: string; claim: string; verdict: string; reason: string }[];
};
export type Node = {
  id: string; run_id: string; parent_id: string | null; depth: number; round: number; title: string; brief: string | null;
  role: "director" | "explorer" | "synthesizer" | "skeptic" | "learner" | "tool"; status: Status;
  output: { learned?: string; gap?: string; error?: string; count?: number; papers?: PaperRef[]; candidates?: (Finding & { name: string })[]; verdict?: string; reason?: string; checks?: Check[]; lessons?: string[]; team?: string[] } | null;
  created_at: string; finished_at: string | null;
};
export type Run = {
  id: string; question: string; status: "running" | "survived" | "exhausted" | "failed"; round: number;
  lab: Lab | null; version: number; tokens: number; max_cycles: number; finding: Finding | null; error: string | null; featured: boolean; created_at: string; finished_at: string | null;
};

const NODE = "id,run_id,parent_id,depth,round,title,brief,role,status,output,created_at,finished_at";
export const loadNodes = async (id: string) => ((await supabase.from("nodes").select(NODE).eq("run_id", id).order("created_at")).data ?? []) as unknown as Node[];
export const loadRun = async (id: string) => (await supabase.from("runs").select().eq("id", id).maybeSingle()).data as Run | null;
export const loadRecent = async () => ((await supabase.from("runs").select().neq("status", "failed").not("lab", "is", null).order("created_at", { ascending: false }).limit(12)).data ?? []) as Run[];
export async function loadFeatured() {
  const { data } = await supabase.from("runs").select().eq("status", "survived").not("lab", "is", null).order("featured", { ascending: false }).order("created_at", { ascending: false }).limit(1);
  return (data?.[0] ?? null) as Run | null;
}
export async function launch(question: string): Promise<string> {
  const r = await fetch(`${url}/functions/v1/dig`, { method: "POST", headers: { "Content-Type": "application/json", apikey: key }, body: JSON.stringify({ question }) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error ?? "Could not start the lab. Try again.");
  return b.run_id;
}
