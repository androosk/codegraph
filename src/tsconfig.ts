import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { Workspace } from "./workspace.ts";

export interface Project {
  configPath: string; // absolute
  dir: string; // absolute directory the config lives in
  options: ts.CompilerOptions;
  fileNames: string[]; // absolute, as TS reports them
}

const SVELTEKIT_INCLUDE = [
  "src/**/*.ts",
  "src/**/*.js",
  "vite.config.ts",
  "test/**/*.ts",
  "tests/**/*.ts",
  "e2e/**/*.ts",
];

function stripBuildOptions(options: ts.CompilerOptions): ts.CompilerOptions {
  const out: ts.CompilerOptions = { ...options, noEmit: true, skipLibCheck: true };
  delete out.incremental;
  delete out.composite;
  delete out.tsBuildInfoFile;
  delete out.declaration;
  delete out.declarationMap;
  delete out.sourceMap;
  delete out.outDir;
  return out;
}

function parse(configPath: string, json: Record<string, unknown>): Project {
  const dir = path.dirname(configPath);
  const parsed = ts.parseJsonConfigFileContent(json, ts.sys, dir, undefined, configPath);
  return { configPath, dir, options: stripBuildOptions(parsed.options), fileNames: parsed.fileNames };
}

// The generated .svelte-kit/tsconfig.json carries the include list and the $lib alias; this stands in when it is absent.
function svelteKitFallback(configPath: string, json: Record<string, unknown>): Project {
  const dir = path.dirname(configPath);
  const compilerOptions = (json.compilerOptions ?? {}) as Record<string, unknown>;
  const synthetic = {
    ...json,
    extends: undefined,
    compilerOptions: {
      lib: ["esnext", "DOM", "DOM.Iterable"],
      module: "esnext",
      moduleResolution: "bundler",
      target: "esnext",
      verbatimModuleSyntax: true,
      ...compilerOptions,
      paths: {
        $lib: ["./src/lib"],
        "$lib/*": ["./src/lib/*"],
        ...((compilerOptions.paths as Record<string, string[]>) ?? {}),
      },
    },
    include: SVELTEKIT_INCLUDE,
  };
  return parse(path.join(dir, "tsconfig.json"), synthetic);
}

export function loadProjects(configPath: string, seen = new Set<string>()): Project[] {
  if (seen.has(configPath)) return [];
  seen.add(configPath);
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error || !read.config) return [];
  const json = read.config as Record<string, unknown>;
  const dir = path.dirname(configPath);

  const extendsPath = typeof json.extends === "string" ? json.extends : null;
  if (extendsPath && extendsPath.includes(".svelte-kit/") && !fs.existsSync(path.resolve(dir, extendsPath))) {
    return [svelteKitFallback(configPath, json)];
  }

  const refs = Array.isArray(json.references) ? (json.references as { path?: string }[]) : [];
  const files = Array.isArray(json.files) ? (json.files as unknown[]) : null;
  if (refs.length && files && files.length === 0) {
    return refs.flatMap((r) => {
      if (!r.path) return [];
      let target = path.resolve(dir, r.path);
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, "tsconfig.json");
      return fs.existsSync(target) ? loadProjects(target, seen) : [];
    });
  }

  return [parse(configPath, json)];
}

export function loadAllProjects(ws: Workspace): Project[] {
  const projects: Project[] = [];
  const seen = new Set<string>();
  for (const rel of ws.tsconfigs) {
    projects.push(...loadProjects(path.join(ws.root, rel), seen));
  }
  return projects;
}
