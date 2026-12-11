import { hierarchy, tree } from "d3-hierarchy";
import type { Node } from "./data";

export type Placed = { node: Node; x: number; y: number; tools: Node[] };
export type Link = { id: string; d: string; to: Node };
export const ROW = 148, TOP = 92;

const curve = (a: Placed, b: Placed) => {
  const m = (a.y + b.y) / 2;
  return `M${a.x},${a.y}C${a.x},${m} ${b.x},${m} ${b.x},${b.y}`;
};

// Each round fans out into explorers, converges on three rival ideas, and each meets its own skeptic.
// If every idea dies, the lab learns, revises its strategy and starts a new cycle below.
export function place(nodes: Node[], width: number) {
  const tools = new Map<string, Node[]>();
  for (const n of nodes) if (n.role === "tool" && n.parent_id) tools.set(n.parent_id, [...(tools.get(n.parent_id) ?? []), n]);
  const placed: Placed[] = [], links: Link[] = [];
  const put = (node: Node, x: number, y: number) => { const p = { node, x, y, tools: tools.get(node.id) ?? [] }; placed.push(p); return p; };
  const director = nodes.find((n) => n.role === "director");
  if (!director) return { placed, links, height: 0 };
  const small = width < 600, row_ = small ? 206 : ROW; // phones wrap labels, so give rows more room
  let head = put(director, width / 2, TOP), y = TOP;

  for (let round = 1; round <= Math.max(...nodes.map((n) => n.round)); round++) {
    const here = nodes.filter((n) => n.round === round);
    const ex = here.filter((n) => n.role === "explorer");
    if (!ex.length) continue;
    const kidsOf = (id: string) => ex.filter((n) => n.parent_id === id);
    type T = { n: Node | null; kids: T[] };
    const build = (n: Node): T => ({ n, kids: kidsOf(n.id).map(build) });
    const root = hierarchy<T>({ n: null, kids: ex.filter((n) => n.parent_id === director.id).map(build) }, (t) => t.kids);
    const pad = Math.min(74, width * 0.14);
    const laid = tree<T>().size([width - pad * 2, root.height * row_]).separation(() => 1)(root);
    const at = new Map<string, Placed>();
    const leaves: Placed[] = [];
    laid.each((h) => {
      if (!h.data.n) return;
      // stagger crowded rows so labels never collide
      const crowd = laid.descendants().filter((o) => o.depth === h.depth);
      const tight = crowd.length > 1 && (width - pad * 2) / crowd.length < 128;
      const p = put(h.data.n, h.x + pad, y + h.y + (tight && crowd.indexOf(h) % 2 ? 46 : 0));
      at.set(h.data.n.id, p);
      if (!h.children) leaves.push(p);
      const from = h.parent?.data.n ? at.get(h.parent.data.n.id)! : head;
      links.push({ id: p.node.id, d: curve(from, p), to: p.node });
    });
    y += root.height * row_ + 34;
    const synth = here.find((k) => k.role === "synthesizer");
    if (!synth) continue;
    y += row_;
    head = put(synth, width / 2, y);
    for (const from of leaves) links.push({ id: `${from.node.id}-${synth.id}`, d: curve(from, head), to: synth });
    const skeptics = here.filter((k) => k.role === "skeptic");
    if (!skeptics.length) continue;
    y += row_;
    const row = skeptics.map((n, i) => put(n, skeptics.length === 1 ? width / 2 : pad + ((width - pad * 2) * (i + 0.5)) / skeptics.length, y + (small && i % 2 ? 46 : 0)));
    for (const p of row) links.push({ id: `${head.node.id}-${p.node.id}`, d: curve(head, p), to: p.node });
    const learner = here.find((k) => k.role === "learner");
    if (!learner) continue;
    y += row_ + 16;
    head = put(learner, width / 2, y);
    for (const from of row) links.push({ id: `${from.node.id}-${learner.id}`, d: curve(from, head), to: learner });
  }
  return { placed, links, height: y + (small ? 160 : 130) };
}
