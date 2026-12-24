import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { GraphBuilder } from "./graph.ts";
import { extractProject, isSourceRel, type ExtractContext } from "./extract.ts";
import { extractMarkdown } from "./markdown.ts";
import { loadAllProjects, type Project } from "./tsconfig.ts";
import { builtAtCommit, loadWorkspace } from "./workspace.ts";

export interface BuildOptions {
  out?: string;
  log?: (msg: string) => void;
}

export interface BuildSummary {
  outFile: string;
  nodes: number;
  edges: number;
  files: number;
  projects: number;
  seconds: number;
  builtAtCommit: string;
}

const DISPATCH_RELATION = "dispatches_to";

// One implementer is a forced target, two is likely, three or more is a guess; scores follow the extraction rubric tiers.
function finalizeDispatchConfidence(graph: GraphBuilder): void {
  const bySource = new Map<string, number>();
  for (const e of graph.edges.values()) if (e.relation === DISPATCH_RELATION) bySource.set(e.source, (bySource.get(e.source) ?? 0) + 1);
  for (const e of graph.edges.values()) {
    if (e.relation !== DISPATCH_RELATION) continue;
    const n = bySource.get(e.source) ?? 1;
    e.confidence_score = n === 1 ? 0.85 : n === 2 ? 0.75 : 0.65;
  }
}

function orphanProject(root: string): Project {
  return {
    configPath: path.join(root, "tsconfig.json"),
    dir: root,
    options: {
      allowJs: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ESNext,
      noEmit: true,
      skipLibCheck: true,
      jsx: ts.JsxEmit.Preserve,
    },
    fileNames: [],
  };
}

export function build(repoPath: string, opts: BuildOptions = {}): BuildSummary {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const ws = loadWorkspace(repoPath);
  const projects = loadAllProjects(ws);
  const graph = new GraphBuilder();
  const ctx: ExtractContext = {
    ws,
    graph,
    projectDirs: [...new Set(projects.map((p) => ws.toRel(p.dir) ?? ""))],
    extracted: new Set(),
    svelteCache: new Map(),
    log,
  };
  log(`${ws.root}: ${ws.tracked.size} tracked files, ${projects.length} tsconfig projects, ${ws.packages.length} packages`);

  let files = 0;
  for (const project of projects) {
    const t = Date.now();
    const result = extractProject(ctx, project);
    files += result.files;
    log(`  ${path.relative(ws.root, project.configPath) || "tsconfig.json"}: ${result.files} files in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  }

  const orphans = [...ws.tracked].filter((rel) => isSourceRel(rel) && !ctx.extracted.has(rel) && !rel.includes("node_modules/"));
  if (orphans.length) {
    const t = Date.now();
    const project = orphanProject(ws.root);
    project.fileNames = orphans.filter((r) => !r.endsWith(".svelte")).map((r) => path.join(ws.root, r));
    const result = extractProject(ctx, project, orphans);
    files += result.files;
    log(`  files outside every tsconfig: ${result.files} in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  }

  const md = extractMarkdown(ws, graph);
  log(`  markdown: ${md.files} files`);
  finalizeDispatchConfidence(graph);

  const commit = builtAtCommit(ws.root);
  const outDir = opts.out ? path.resolve(opts.out) : path.join(ws.root, "graphify-out");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "graph.json");
  const tmp = outFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(graph.toJSON(commit)));
  fs.renameSync(tmp, outFile);

  return {
    outFile,
    nodes: graph.nodes.size,
    edges: graph.edges.size,
    files,
    projects: projects.length,
    seconds: (Date.now() - started) / 1000,
    builtAtCommit: commit,
  };
}
