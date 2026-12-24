// Field names follow graphify's graph.json, so tools that read its output can read this one.

export type Confidence = "EXTRACTED" | "INFERRED";

export type NodeKind =
  | "file"
  | "component"
  | "document"
  | "function"
  | "class"
  | "method"
  | "property"
  | "interface"
  | "type"
  | "member"
  | "enum"
  | "variable"
  | "external";

export interface GNode {
  id: string;
  label: string;
  norm_label: string;
  qualified: string;
  kind: NodeKind;
  file_type: "code" | "document" | "external";
  source_file: string;
  source_location: string;
  end_line?: number;
  community: number;
  community_name: string;
  type?: "external";
}

export interface GEdge {
  source: string;
  target: string;
  relation: string;
  confidence: Confidence;
  confidence_score: number;
  source_file: string;
  source_location: string;
  weight: number;
}

export interface GraphJson {
  directed: true;
  multigraph: false;
  graph: Record<string, unknown>;
  nodes: GNode[];
  links: GEdge[];
  built_at_commit: string;
}

export class GraphBuilder {
  readonly nodes = new Map<string, GNode>();
  readonly edges = new Map<string, GEdge>();

  addNode(node: GNode): GNode {
    const existing = this.nodes.get(node.id);
    if (existing) return existing;
    this.nodes.set(node.id, node);
    return node;
  }

  hasNode(id: string): boolean {
    return this.nodes.has(id);
  }

  addEdge(edge: Omit<GEdge, "weight">): void {
    if (edge.source === edge.target) return;
    const key = `${edge.source}\u0000${edge.target}\u0000${edge.relation}`;
    const existing = this.edges.get(key);
    if (existing) {
      existing.weight += 1;
      return;
    }
    this.edges.set(key, { ...edge, weight: 1 });
  }

  toJSON(builtAtCommit: string): GraphJson {
    return {
      directed: true,
      multigraph: false,
      graph: { generator: "codegraph" },
      nodes: [...this.nodes.values()],
      links: [...this.edges.values()],
      built_at_commit: builtAtCommit,
    };
  }
}

export function normLabel(label: string): string {
  return label.toLowerCase();
}

export function externalNode(pkg: string): GNode {
  return {
    id: `ref:${pkg}`,
    label: pkg,
    norm_label: normLabel(pkg),
    qualified: pkg,
    kind: "external",
    file_type: "external",
    source_file: "",
    source_location: "",
    community: -1,
    community_name: "external",
    type: "external",
  };
}
