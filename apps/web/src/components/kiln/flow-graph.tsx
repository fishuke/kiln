import { cn } from "@/lib/utils";
import { type Flow, FLOW, layoutFlow, type PlacedNode, type RoutedEdge } from "@/lib/flow-layout";

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * A factory's flow drawn as SVG: stages left to right from the entry, edges with their
 * conditions, and loops as dashed back edges under the stages. Hover a stage or an edge for
 * its full text. Renders on the server; a wide flow shrinks to fit, then scrolls sideways.
 */
export function FlowGraph({ id, flow, label }: { id: string; flow: Flow; label: string }) {
  const g = layoutFlow(flow);
  const arrow = `flow-arrow-${id}`;
  const failArrow = `flow-arrow-fail-${id}`;
  return (
    <div className="overflow-x-auto rounded-xl border bg-muted/30">
      <svg role="img" aria-label={label} viewBox={`0 0 ${g.width} ${g.height}`} className="block h-auto w-full" style={{ minWidth: Math.round(g.width * 0.75), maxWidth: g.width }}>
        <title>{label}</title>
        <defs>
          <marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 L10 5 L0 10 z" className="fill-muted-foreground" />
          </marker>
          <marker id={failArrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 L10 5 L0 10 z" className="fill-rose-500" />
          </marker>
        </defs>
        {g.edges.map((e) => (
          <Edge key={e.id} edge={e} marker={e.tone === "fail" ? failArrow : arrow} />
        ))}
        {g.nodes.map((n) => (
          <Node key={n.id} node={n} entry={n.id === flow.entry} />
        ))}
      </svg>
    </div>
  );
}

function Edge({ edge: e, marker }: { edge: RoutedEdge; marker: string }) {
  const fail = e.tone === "fail";
  const text = e.label ? clip(e.label, e.back ? 40 : 20) : undefined;
  const w = text ? text.length * 5.6 + 12 : 0;
  return (
    <g>
      <title>{e.label ? `${e.from} → ${e.to}: ${e.label}` : `${e.from} → ${e.to}`}</title>
      <path d={e.path} fill="none" markerEnd={`url(#${marker})`} strokeWidth={1.5} strokeDasharray={e.back ? "5 4" : undefined} className={fail ? "stroke-rose-500" : "stroke-muted-foreground/70"} />
      {text && (
        <g transform={`translate(${e.labelX} ${e.labelY})`}>
          <rect x={-w / 2} y={-9} width={w} height={18} rx={9} className={cn("stroke-border", fail ? "fill-rose-50 dark:fill-rose-950" : "fill-background")} />
          <text textAnchor="middle" dominantBaseline="central" fontSize={10.5} className={fail ? "fill-rose-600 dark:fill-rose-400" : "fill-muted-foreground"}>
            {text}
          </text>
        </g>
      )}
    </g>
  );
}

function Node({ node: n, entry }: { node: PlacedNode; entry: boolean }) {
  const end = n.kind === "end";
  const hover = [n.title, n.subtitle, n.detail].filter(Boolean).join("\n");
  let bx = n.x + 12;
  return (
    <g>
      <title>{hover}</title>
      <rect
        x={n.x}
        y={n.y}
        width={n.w}
        height={n.h}
        rx={end ? n.h / 2 : 12}
        strokeWidth={entry ? 2 : 1}
        strokeDasharray={end ? "4 3" : undefined}
        className={cn("fill-card", entry ? "stroke-primary" : "stroke-border")}
      />
      {entry && <circle cx={n.x} cy={n.y + n.h / 2} r={5} className="fill-primary" />}
      <text x={end ? n.x + n.w / 2 : n.x + 12} y={n.y + (n.subtitle || n.badges ? 22 : n.h / 2)} textAnchor={end ? "middle" : "start"} dominantBaseline="central" fontSize={13} fontWeight={500} className="fill-foreground">
        {clip(n.title, 24)}
      </text>
      {n.subtitle && (
        <text x={n.x + 12} y={n.y + 40} dominantBaseline="central" fontSize={11} className={n.kind === "action" ? "fill-muted-foreground italic" : "fill-muted-foreground"}>
          {clip(n.subtitle, 28)}
        </text>
      )}
      {n.badges?.map((b) => {
        const text = clip(b.label, 22);
        const w = text.length * 5.4 + 12;
        const x = bx;
        bx += w + 4;
        if (x + w > n.x + FLOW.nodeW - 8) return null;
        const gate = b.tone === "gate";
        return (
          <g key={b.label} transform={`translate(${x} ${n.y + n.h - 20})`}>
            <rect width={w} height={14} rx={7} className={gate ? "fill-amber-100 dark:fill-amber-950" : "fill-muted"} />
            <text x={w / 2} y={7} textAnchor="middle" dominantBaseline="central" fontSize={9.5} className={gate ? "fill-amber-700 dark:fill-amber-400" : "fill-muted-foreground"}>
              {text}
            </text>
          </g>
        );
      })}
    </g>
  );
}
