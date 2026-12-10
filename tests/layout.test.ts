import assert from "node:assert/strict";
import { test } from "node:test";
import type { Node } from "../src/data.ts";
import { place, type Placed } from "../src/layout.ts";

// Widths of an .agent card in the stylesheet: 140px on desktop, 104px at 860px and below.
const DESKTOP_CARD = 140, PHONE_CARD = 104;

const node = (id: string, role: Node["role"], round: number, parent_id: string | null): Node => ({
  id, run_id: "run", parent_id, depth: 0, round, title: id, brief: null, role,
  status: "done", output: null, created_at: "2026-01-01T00:00:00Z", finished_at: null,
});

// The shape the Edge Function produces: three explorers a cycle, capped at seven with their follow-ups,
// then one synthesizer, three skeptics, and a learner that opens the next cycle.
function lab(cycles: number): Node[] {
  const nodes = [node("director", "director", 0, null)];
  for (let c = 1; c <= cycles; c++) {
    for (const i of [1, 2, 3]) {
      nodes.push(node(`c${c}-ex${i}`, "explorer", c, "director"), node(`c${c}-tool${i}`, "tool", c, `c${c}-ex${i}`));
      nodes.push(node(`c${c}-ex${i}a`, "explorer", c, `c${c}-ex${i}`));
    }
    nodes.push(node(`c${c}-ex1b`, "explorer", c, `c${c}-ex1a`));
    nodes.push(node(`c${c}-synth`, "synthesizer", c, "director"));
    for (const i of [1, 2, 3]) nodes.push(node(`c${c}-skeptic${i}`, "skeptic", c, "director"));
    if (c < cycles) nodes.push(node(`c${c}-learner`, "learner", c, "director"));
  }
  return nodes;
}

function assertNoOverlap(placed: Placed[], card: number) {
  for (const [y, row] of Map.groupBy(placed, (p) => p.y)) {
    const sorted = [...row].sort((a, b) => a.x - b.x);
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i].x - sorted[i - 1].x;
      assert.ok(gap >= card, `${sorted[i - 1].node.id} and ${sorted[i].node.id} are ${gap.toFixed(1)}px apart at y=${y}; cards are ${card}px wide`);
    }
  }
}

const ys = (placed: Placed[], round: number, skip: string[] = []) =>
  placed.filter((p) => p.node.round === round && !skip.includes(p.node.role)).map((p) => p.y);

test("places every agent once and hangs tools on the agent that used them", () => {
  const nodes = lab(3);
  const { placed, links } = place(nodes, 720);
  const agents = nodes.filter((n) => n.role !== "tool").map((n) => n.id).sort();
  assert.deepEqual(placed.map((p) => p.node.id).sort(), agents);
  assert.deepEqual(placed.find((p) => p.node.id === "c2-ex3")?.tools.map((t) => t.id), ["c2-tool3"]);
  assert.equal(new Set(links.map((l) => l.id)).size, links.length, "link ids are used as React keys");
});

test("agents sharing a row do not overlap on desktop", () => {
  for (const width of [720, 1000, 1400]) assertNoOverlap(place(lab(4), width).placed, DESKTOP_CARD);
});

test("agents sharing a row do not overlap on a 390px phone", () => {
  assertNoOverlap(place(lab(4), 390).placed, PHONE_CARD);
});

test("each cycle sits wholly below the last, with the learner between them", () => {
  for (const width of [390, 720]) {
    const { placed, height } = place(lab(4), width);
    for (let c = 1; c < 4; c++) {
      const learner = placed.find((p) => p.node.id === `c${c}-learner`)!;
      assert.ok(learner.y > Math.max(...ys(placed, c, ["learner"])), `learner ${c} is below cycle ${c}`);
      assert.ok(learner.y < Math.min(...ys(placed, c + 1)), `learner ${c} is above cycle ${c + 1}`);
    }
    assert.ok(height > Math.max(...placed.map((p) => p.y)), "the canvas is tall enough for the last row");
  }
});

test("an empty list places nothing", () => {
  assert.deepEqual(place([], 720), { placed: [], links: [], height: 0 });
});

test("a run that has only just started shows the director alone", () => {
  const { placed, links } = place([node("director", "director", 0, null)], 720);
  assert.deepEqual(placed.map((p) => p.node.id), ["director"]);
  assert.equal(links.length, 0);
});
