import fs from "node:fs";
import path from "node:path";
import type { GraphJson } from "./graph.ts";

function count<T>(items: Iterable<T>, key: (item: T) => string | undefined): [string, number][] {
  const map = new Map<string, number>();
  for (const item of items) {
    const k = key(item) ?? "(none)";
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

export function loadGraph(target: string): GraphJson {
  let file = target;
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "graphify-out", "graph.json");
  return JSON.parse(fs.readFileSync(file, "utf8")) as GraphJson;
}

export function statsReport(graph: GraphJson): string {
  const lines: string[] = [];
  const nodes = graph.nodes;
  const edges = graph.links;
  lines.push(`nodes ${nodes.length}  edges ${edges.length}  directed=${graph.directed}  built_at_commit=${graph.built_at_commit}`);
  lines.push("");
  lines.push("nodes by kind");
  for (const [k, n] of count(nodes, (x) => (x as { kind?: string }).kind)) lines.push(`  ${k.padEnd(12)} ${n}`);
  lines.push("");
  lines.push("edges by relation");
  for (const [k, n] of count(edges, (x) => x.relation)) lines.push(`  ${k.padEnd(16)} ${n}`);
  lines.push("");
  lines.push("edges by confidence");
  for (const [k, n] of count(edges, (x) => x.confidence)) lines.push(`  ${k.padEnd(12)} ${n}`);
  lines.push("");
  const deg = new Map<string, number>();
  for (const e of edges) {
    if (e.relation === "contains") continue;
    deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
    deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
  }
  const label = new Map(nodes.map((n) => [n.id, n]));
  lines.push("most connected (contains edges excluded)");
  for (const [id, d] of [...deg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    const n = label.get(id);
    lines.push(`  ${String(d).padStart(5)}  ${n?.qualified ?? id}  ${n?.source_file ?? ""}`);
  }
  lines.push("");
  lines.push("communities");
  for (const [k, n] of count(nodes, (x) => x.community_name).slice(0, 20)) lines.push(`  ${k.padEnd(40)} ${n}`);
  return lines.join("\n");
}
