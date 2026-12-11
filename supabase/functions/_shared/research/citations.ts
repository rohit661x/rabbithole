// Citations: models only ever see sources under short labels ([P1], [D1]) and may only cite those.
// Every label a model returns is mapped back to a stored source id ("S7"). A label that was not
// shown to the model is dropped and counted, never passed through, so a report can only cite
// sources that were actually retrieved in this run.
import type { EvidenceLink } from "../../../../packages/contracts/src/index.ts";
import type { StoredSource } from "../execution/port.ts";

export type Stance = EvidenceLink["stance"];
export const STANCES: Stance[] = ["supports", "challenges", "context"];

export interface Labelled {
  /** The <papers> block to put in a prompt. */
  block: string;
  /** Label ("P1") to the stored source it stands for. */
  byLabel: Map<string, StoredSource>;
  /** Stored ids shown to the model, in label order: what was inspected. */
  shown: string[];
}

/** Label sources for a prompt. Abstracts are clipped to `chars`. */
export function labelSources(sources: StoredSource[], prefix: "P" | "D", chars: number): Labelled {
  const byLabel = new Map<string, StoredSource>();
  const parts = sources.map((s, i) => {
    const label = `${prefix}${i + 1}`;
    byLabel.set(label, s);
    return `[${label}] ${s.title} (${s.year ?? "n.d."})\n${s.abstract.slice(0, chars)}`;
  });
  return { block: `<papers>\n${parts.join("\n\n")}\n</papers>`, byLabel, shown: sources.map((s) => s.id) };
}

/** Counts labels that resolved and labels that were dropped across one stage. */
export class Citations {
  dropped = 0;
  kept = 0;

  /** Resolve one label ("P3", "[P3]"). Anything else, or a label that was not shown, is dropped. */
  resolve(ref: string, byLabel: Map<string, StoredSource>): StoredSource | null {
    const m = String(ref ?? "").trim().match(/^\[?\s*([PD])\s*(\d+)\s*\]?$/i);
    const s = m ? byLabel.get(`${m[1].toUpperCase()}${Number(m[2])}`) ?? null : null;
    if (s) this.kept++;
    else if (String(ref ?? "").trim()) this.dropped++;
    return s;
  }

  /** Map model evidence to links. Unknown labels are dropped; one link per source. */
  links(refs: { label: string; stance?: string; reason?: string }[], byLabel: Map<string, StoredSource>): EvidenceLink[] {
    const out: EvidenceLink[] = [];
    for (const r of refs ?? []) {
      const s = this.resolve(r.label, byLabel);
      if (!s || out.some((l) => l.source_id === s.id)) continue;
      const stance = (STANCES as string[]).includes(r.stance ?? "") ? (r.stance as Stance) : "context";
      out.push({ source_id: s.id, stance, reason: prose(r.reason ?? ""), access: s.access });
    }
    return out;
  }
}

/** Labels like [P3] mean nothing to a reader, so take them out of prose (as the legacy engine does). */
export const prose = (t: string) =>
  String(t ?? "").replace(/\s*\(?\[[PD]\d+\](?:\s*(?:,|and)\s*\[[PD]\d+\])*\)?/g, (_m, at) => (at === 0 ? "This paper" : "")).trim();
