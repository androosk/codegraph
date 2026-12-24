import fs from "node:fs";
import path from "node:path";
import { GraphBuilder, normLabel, type GNode } from "./graph.ts";
import type { Workspace } from "./workspace.ts";

const IDENT = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
const PATHLIKE = /\.(ts|tsx|js|mjs|cjs|svelte|sql|json|md|yml|yaml)$/;
const MAX_MATCHES = 3;
const MIN_IDENT_LENGTH = 4;

function isHiddenPath(rel: string): boolean {
  return rel.split("/").some((seg) => seg.startsWith("."));
}

export function extractMarkdown(ws: Workspace, graph: GraphBuilder): { files: number } {
  const byNorm = new Map<string, string[]>();
  const byQualified = new Map<string, string[]>();
  for (const n of graph.nodes.values()) {
    if (n.file_type !== "code" || n.kind === "file" || n.kind === "component") continue;
    (byNorm.get(n.norm_label) ?? byNorm.set(n.norm_label, []).get(n.norm_label)!).push(n.id);
    const q = n.qualified.toLowerCase();
    (byQualified.get(q) ?? byQualified.set(q, []).get(q)!).push(n.id);
  }
  const trackedByBasename = new Map<string, string[]>();
  for (const rel of ws.tracked) {
    const base = path.posix.basename(rel);
    (trackedByBasename.get(base) ?? trackedByBasename.set(base, []).get(base)!).push(rel);
  }

  const fileNode = (rel: string, kind: GNode["kind"], fileType: GNode["file_type"]): string => {
    if (!graph.hasNode(rel)) {
      const pkg = ws.packageOf(rel);
      graph.addNode({
        id: rel,
        label: path.posix.basename(rel),
        norm_label: normLabel(path.posix.basename(rel)),
        qualified: rel,
        kind,
        file_type: fileType,
        source_file: rel,
        source_location: "L1",
        community: pkg.community,
        community_name: pkg.name,
      });
    }
    return rel;
  };

  const resolveTrackedPath = (text: string, fromDir: string): string | null => {
    const cleaned = text.replace(/^\.\//, "");
    const relative = path.posix.normalize(path.posix.join(fromDir, cleaned));
    if (ws.tracked.has(relative)) return relative;
    if (ws.tracked.has(cleaned)) return cleaned;
    const candidates = (trackedByBasename.get(path.posix.basename(cleaned)) ?? []).filter((r) => r.endsWith("/" + cleaned) || r === cleaned);
    return candidates.length === 1 ? candidates[0]! : null;
  };

  let files = 0;
  for (const rel of ws.tracked) {
    if (!rel.endsWith(".md") || isHiddenPath(rel) || rel.includes("node_modules/")) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(ws.root, rel), "utf8");
    } catch {
      continue;
    }
    files++;
    const docId = fileNode(rel, "document", "document");
    const fromDir = path.posix.dirname(rel);
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      const lineNo = i + 1;
      const link = (target: string, confidence: "EXTRACTED" | "INFERRED", score: number) =>
        graph.addEdge({ source: docId, target, relation: "references", confidence, confidence_score: score, source_file: rel, source_location: `L${lineNo}` });

      for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) {
        const href = m[1]!;
        if (/^[a-z]+:/.test(href) || href.startsWith("#")) continue;
        const found = resolveTrackedPath(href.split("#")[0]!, fromDir);
        if (found && found !== rel) link(fileNode(found, found.endsWith(".md") ? "document" : "file", found.endsWith(".md") ? "document" : "code"), "EXTRACTED", 1);
      }

      for (const m of line.matchAll(/`([^`\n]{2,120})`/g)) {
        const span = m[1]!.trim();
        if (PATHLIKE.test(span)) {
          const found = resolveTrackedPath(span, fromDir);
          if (found && found !== rel) link(fileNode(found, found.endsWith(".md") ? "document" : "file", found.endsWith(".md") ? "document" : "code"), "EXTRACTED", 1);
          continue;
        }
        const ident = span.replace(/\(\)$/, "");
        if (!IDENT.test(ident)) continue;
        const matches = ident.includes(".") ? byQualified.get(ident.toLowerCase()) : ident.length >= MIN_IDENT_LENGTH ? byNorm.get(ident.toLowerCase()) : undefined;
        if (!matches || matches.length === 0 || matches.length > MAX_MATCHES) continue;
        for (const id of matches) link(id, "INFERRED", 0.6);
      }
    });
  }
  return { files };
}
