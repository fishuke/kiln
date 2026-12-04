/**
 * Lays out a factory's flow (a blueprint or a pipeline) as a left-to-right graph: stages in
 * layers from the entry, branches side by side, and loops drawn as back edges below the nodes.
 * Pure and dependency-free, so the pipelines page can render it as plain SVG on the server.
 */

export type FlowBadge = { label: string; tone?: "gate" | "muted" };
export type FlowNode = { id: string; title: string; subtitle?: string; detail?: string; kind?: "stage" | "action" | "end"; badges?: FlowBadge[] };
export type FlowEdge = { id: string; from: string; to: string; label?: string; tone?: "fail" };
export type Flow = { entry: string; nodes: FlowNode[]; edges: FlowEdge[] };

export type PlacedNode = FlowNode & { x: number; y: number; w: number; h: number; layer: number };
export type RoutedEdge = FlowEdge & { back: boolean; path: string; labelX: number; labelY: number };
export type FlowLayout = { nodes: PlacedNode[]; edges: RoutedEdge[]; width: number; height: number };

export const FLOW = { nodeW: 184, nodeH: 72, gapX: 136, gapY: 28, pad: 16, lane: 26 } as const;

const r = (n: number) => Math.round(n * 10) / 10;

/** The edges that close a loop: found by a depth-first walk from the entry, then from every stage it missed. */
function backEdges(entry: string, ids: string[], edges: FlowEdge[]): Set<string> {
  const out = new Map<string, FlowEdge[]>(ids.map((id) => [id, []]));
  for (const e of edges) out.get(e.from)?.push(e);
  const state = new Map<string, "open" | "done">();
  const back = new Set<string>();
  const visit = (id: string) => {
    state.set(id, "open");
    for (const e of out.get(id) ?? []) {
      const s = state.get(e.to);
      if (s === "open") back.add(e.id);
      else if (!s) visit(e.to);
    }
    state.set(id, "done");
  };
  for (const id of [entry, ...ids]) if (out.has(id) && !state.has(id)) visit(id);
  return back;
}

/** Longest-path layers over the forward edges, starting at `base` for stages with no forward predecessor in `set`. */
function layers(set: string[], forward: FlowEdge[], base: number, into: Map<string, number>) {
  const inSet = new Set(set);
  const preds = new Map<string, string[]>(set.map((id) => [id, []]));
  for (const e of forward) if (inSet.has(e.from) && inSet.has(e.to)) preds.get(e.to)!.push(e.from);
  const layerOf = (id: string, seen = new Set<string>()): number => {
    const known = into.get(id);
    if (known !== undefined) return known;
    seen.add(id);
    const ps = preds.get(id)!.filter((p) => !seen.has(p));
    const l = ps.length ? Math.max(...ps.map((p) => layerOf(p, seen) + 1)) : base;
    into.set(id, l);
    return l;
  };
  for (const id of set) layerOf(id);
}

export function layoutFlow(flow: Flow): FlowLayout {
  const { nodeW: W, nodeH: H, gapX, gapY, pad, lane } = FLOW;
  const ids = flow.nodes.map((n) => n.id);
  const known = new Set(ids);
  const edges = flow.edges.filter((e) => known.has(e.from) && known.has(e.to));
  const back = backEdges(flow.entry, ids, edges);
  const forward = edges.filter((e) => !back.has(e.id));

  // Stages reachable from the entry come first; any others follow in later layers.
  const reach = new Set<string>();
  const walk = (id: string) => {
    if (reach.has(id) || !known.has(id)) return;
    reach.add(id);
    for (const e of forward) if (e.from === id) walk(e.to);
  };
  walk(flow.entry);
  const layerOf = new Map<string, number>();
  layers(
    ids.filter((id) => reach.has(id)),
    forward,
    0,
    layerOf,
  );
  const after = reach.size ? Math.max(...[...reach].map((id) => layerOf.get(id)!)) + 1 : 0;
  layers(
    ids.filter((id) => !reach.has(id)),
    forward,
    after,
    layerOf,
  );

  // Order each layer by where its predecessors sit, so branches don't cross needlessly.
  const columns: string[][] = [];
  for (const id of ids) (columns[layerOf.get(id)!] ??= []).push(id);
  const row = new Map<string, number>();
  for (const col of columns) {
    if (!col) continue;
    const weight = (id: string) => {
      const ps = forward.filter((e) => e.to === id && row.has(e.from)).map((e) => row.get(e.from)!);
      return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : Number.POSITIVE_INFINITY;
    };
    const order = col.map((id, i) => ({ id, i, w: weight(id) })).sort((a, b) => a.w - b.w || a.i - b.i);
    order.forEach(({ id }, i) => row.set(id, i));
  }

  const colHeight = (n: number) => n * H + (n - 1) * gapY;
  const tallest = Math.max(1, ...columns.map((c) => c?.length ?? 0));
  const bodyH = colHeight(tallest);
  const placed = new Map<string, PlacedNode>();
  for (const n of flow.nodes) {
    const layer = layerOf.get(n.id)!;
    const offset = (bodyH - colHeight(columns[layer]!.length)) / 2;
    placed.set(n.id, { ...n, layer, w: W, h: H, x: pad + layer * (W + gapX), y: pad + offset + row.get(n.id)! * (H + gapY) });
  }

  let lanes = 0;
  const routed: RoutedEdge[] = edges.map((e) => {
    const a = placed.get(e.from)!;
    const b = placed.get(e.to)!;
    if (back.has(e.id)) {
      const y = pad + bodyH + ++lanes * lane;
      const x1 = a.x + a.w / 2 + 14;
      const x2 = b.x + b.w / 2 - 14;
      return { ...e, back: true, path: `M${r(x1)} ${r(a.y + a.h)} V${r(y)} H${r(x2)} V${r(b.y + b.h)}`, labelX: r((x1 + x2) / 2), labelY: r(y) };
    }
    const [x1, y1, x2, y2] = [a.x + a.w, a.y + a.h / 2, b.x, b.y + b.h / 2];
    const dx = (x2 - x1) / 2;
    return {
      ...e,
      back: false,
      path: `M${r(x1)} ${r(y1)} C${r(x1 + dx)} ${r(y1)} ${r(x2 - dx)} ${r(y2)} ${r(x2)} ${r(y2)}`,
      labelX: r((x1 + x2) / 2),
      labelY: r((y1 + y2) / 2),
    };
  });

  return {
    nodes: [...placed.values()],
    edges: routed,
    width: pad * 2 + columns.length * W + Math.max(0, columns.length - 1) * gapX,
    height: pad * 2 + bodyH + (lanes ? lanes * lane + 10 : 0),
  };
}

type BlueprintDef = {
  entry: string;
  stages: Record<string, { prompt: string; inputs?: string; outputs?: string }>;
  edges?: Record<string, { from: string; to: string; when: string }>;
  staffing: Record<string, string>;
};

/** A blueprint's stages, staffed agents and conditional edges, ending in the hand-off to a person. */
export function blueprintFlow(bp: BlueprintDef): Flow {
  const ids = Object.keys(bp.stages);
  const edges: FlowEdge[] = Object.entries(bp.edges ?? {}).map(([id, e]) => ({ id, from: e.from, to: e.to, label: e.when }));
  const back = backEdges(bp.entry, ids, edges);
  const nodes: FlowNode[] = ids.map((id) => ({ id, title: id, subtitle: bp.staffing[id], detail: bp.stages[id]!.prompt }));
  // A stage ends the workflow when no edge holds; draw that from the stages with no way forward.
  const ends = ids.filter((id) => !edges.some((e) => e.from === id && !back.has(e.id)));
  if (ends.length) {
    nodes.push({ id: "$end", title: "Hand off", detail: "The pull request goes to a person.", kind: "end" });
    for (const id of ends) edges.push({ id: `${id}->$end`, from: id, to: "$end", ...(edges.some((e) => e.from === id) ? { label: "no edge holds" } : {}) });
  }
  return { entry: bp.entry, nodes, edges };
}

type PipelineDef = {
  stages: {
    id: string;
    agent?: string;
    action?: string;
    gate?: string;
    skip_if?: string;
    fan_out?: string;
    on_fail?: string;
    max_loops?: number;
    advisory?: boolean;
  }[];
};

const ACTIONS: Record<string, string> = { "preview.deploy": "Deploy preview", handoff: "Hand off" };

/** A pipeline's stages in order, with gates and advisory stages marked and failures sent back. */
export function pipelineFlow(p: PipelineDef): Flow {
  const nodes: FlowNode[] = p.stages.map((s) => {
    const badges: FlowBadge[] = [];
    if (s.gate) badges.push({ label: `gate ${s.gate}`, tone: "gate" });
    if (s.advisory) badges.push({ label: "advisory", tone: "muted" });
    if (s.skip_if) badges.push({ label: "skippable", tone: "muted" });
    if (s.fan_out === "per_user_story") badges.push({ label: "per user story", tone: "muted" });
    return {
      id: s.id,
      title: s.id,
      subtitle: s.agent ? `agent ${s.agent}` : (ACTIONS[s.action ?? ""] ?? s.action),
      kind: s.agent ? "stage" : "action",
      ...(s.skip_if ? { detail: `Skipped when ${s.skip_if}` } : {}),
      ...(badges.length ? { badges } : {}),
    };
  });
  const edges: FlowEdge[] = p.stages.slice(1).map((s, i) => {
    const prev = p.stages[i]!;
    return { id: `${prev.id}->${s.id}`, from: prev.id, to: s.id, ...(prev.gate ? { label: "approved" } : {}) };
  });
  for (const s of p.stages)
    if (s.on_fail) edges.push({ id: `${s.id}-fail->${s.on_fail}`, from: s.id, to: s.on_fail, label: `on failure, up to ${s.max_loops ?? 3}×`, tone: "fail" });
  return { entry: p.stages[0]?.id ?? "", nodes, edges };
}
