import { describe, expect, it } from "vitest";
import { blueprintFlow, layoutFlow, pipelineFlow } from "./flow-layout";

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("layoutFlow", () => {
  it("puts each stage one layer after the stage it comes from, and marks loops as back edges", () => {
    const g = layoutFlow({
      entry: "a",
      nodes: [
        { id: "a", title: "a" },
        { id: "b", title: "b" },
        { id: "c", title: "c" },
      ],
      edges: [
        { id: "ab", from: "a", to: "b" },
        { id: "bc", from: "b", to: "c" },
        { id: "ca", from: "c", to: "a", label: "changes requested" },
      ],
    });
    expect(Object.fromEntries(g.nodes.map((n) => [n.id, n.layer]))).toEqual({ a: 0, b: 1, c: 2 });
    expect(Object.fromEntries(g.edges.map((e) => [e.id, e.back]))).toEqual({ ab: false, bc: false, ca: true });
    const [a, b] = [g.nodes[0]!, g.nodes[1]!];
    expect(b.x).toBeGreaterThan(a.x + a.w);
    // A back edge runs below every node, so the drawing is taller than its nodes.
    expect(g.height).toBeGreaterThan(Math.max(...g.nodes.map((n) => n.y + n.h)));
  });

  it("places branches side by side without overlapping, and joins them in a later layer", () => {
    const g = layoutFlow({
      entry: "triage",
      nodes: ["triage", "design", "spec", "build", "ship"].map((id) => ({ id, title: id })),
      edges: [
        { id: "1", from: "triage", to: "design", label: "large project" },
        { id: "2", from: "triage", to: "spec", label: "schema change" },
        { id: "3", from: "triage", to: "build", label: "simple bug" },
        { id: "4", from: "design", to: "build" },
        { id: "5", from: "spec", to: "build" },
        { id: "6", from: "build", to: "ship" },
      ],
    });
    const layer = Object.fromEntries(g.nodes.map((n) => [n.id, n.layer]));
    expect(layer).toEqual({ triage: 0, design: 1, spec: 1, build: 2, ship: 3 });
    for (const a of g.nodes) for (const b of g.nodes) if (a !== b) expect(overlaps(a, b)).toBe(false);
    for (const n of g.nodes) expect(n.x + n.w).toBeLessThanOrEqual(g.width);
    for (const e of g.edges) expect(e.path).toMatch(/^M[\d.]+ [\d.]+ /);
  });

  it("keeps stages no edge reaches, after the reachable ones", () => {
    const g = layoutFlow({
      entry: "a",
      nodes: [
        { id: "a", title: "a" },
        { id: "lost", title: "lost" },
      ],
      edges: [],
    });
    expect(g.nodes.map((n) => [n.id, n.layer])).toEqual([
      ["a", 0],
      ["lost", 1],
    ]);
  });

  it("draws a stage that loops on itself as a back edge", () => {
    const g = layoutFlow({ entry: "a", nodes: [{ id: "a", title: "a" }], edges: [{ id: "aa", from: "a", to: "a" }] });
    expect(g.edges[0]!.back).toBe(true);
  });

  it("ignores edges to stages that do not exist", () => {
    const g = layoutFlow({ entry: "a", nodes: [{ id: "a", title: "a" }], edges: [{ id: "x", from: "a", to: "nope" }] });
    expect(g.edges).toEqual([]);
  });
});

describe("blueprintFlow", () => {
  it("draws each stage with its staffed agent, the edges with their conditions, and the hand-off after the last stages", () => {
    const f = blueprintFlow({
      entry: "draft",
      stages: { draft: { prompt: "Write it." }, check: { prompt: "Review it." } },
      edges: { "to-check": { from: "draft", to: "check", when: "the change is written" }, back: { from: "check", to: "draft", when: "changes requested" } },
      staffing: { foreman: "foreman", draft: "implement", check: "review" },
    });
    expect(f.entry).toBe("draft");
    expect(f.nodes.map((n) => [n.id, n.subtitle, n.kind ?? "stage"])).toEqual([
      ["draft", "implement", "stage"],
      ["check", "review", "stage"],
      ["$end", undefined, "end"],
    ]);
    expect(f.nodes[0]!.detail).toBe("Write it.");
    expect(f.edges.map((e) => [e.from, e.to, e.label])).toEqual([
      ["draft", "check", "the change is written"],
      ["check", "draft", "changes requested"],
      ["check", "$end", "no edge holds"],
    ]);
  });
});

describe("pipelineFlow", () => {
  it("draws the stages in order, marks gates and advisory stages, and sends failures back", () => {
    const f = pipelineFlow({
      stages: [
        { id: "spec", agent: "spec", gate: "spec-approval" },
        { id: "build", agent: "implement" },
        { id: "review", agent: "review", on_fail: "build", max_loops: 2, advisory: true },
        { id: "handoff", action: "handoff" },
      ],
    });
    expect(f.entry).toBe("spec");
    expect(f.nodes.map((n) => [n.id, n.subtitle, n.badges?.map((b) => b.label)])).toEqual([
      ["spec", "agent spec", ["gate spec-approval"]],
      ["build", "agent implement", undefined],
      ["review", "agent review", ["advisory"]],
      ["handoff", "Hand off", undefined],
    ]);
    expect(f.edges.map((e) => [e.from, e.to, e.label, e.tone])).toEqual([
      ["spec", "build", "approved", undefined],
      ["build", "review", undefined, undefined],
      ["review", "handoff", undefined, undefined],
      ["review", "build", "on failure, up to 2×", "fail"],
    ]);
  });
});
