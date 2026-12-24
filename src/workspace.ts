import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface Package {
  dir: string; // repo-relative, "" for the root
  name: string;
  community: number;
  manifest: Record<string, unknown>;
}

export interface Workspace {
  root: string;
  tracked: Set<string>;
  packages: Package[];
  tsconfigs: string[]; // repo-relative paths to tsconfig.json files
  packageOf(rel: string): Package;
  toRel(abs: string): string | null;
  // Absolute source path for a bare specifier that names a workspace package, following its exports map to src.
  resolveWorkspaceSpecifier(spec: string): string | null;
  // Source file for a built declaration file inside the repo (dist/x.d.ts to src/x.ts), when one exists.
  sourceForBuilt(abs: string): string | null;
}

export function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no .git found above ${start}`);
    dir = parent;
  }
}

export function builtAtCommit(root: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}

function gitTrackedFiles(root: string): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  return out.split("\0").filter(Boolean);
}

function readManifest(abs: string): Record<string, unknown> {
  try {
    const json = JSON.parse(fs.readFileSync(abs, "utf8")) as unknown;
    return json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const SOURCE_CANDIDATES = [".ts", ".tsx", ".mts", ".js", ".mjs", ".jsx"];

function builtToSource(abs: string): string | null {
  const m = /^(.*)\/(dist|build|lib|out)\/(.*?)(\.d\.ts|\.d\.mts|\.js|\.mjs)$/.exec(abs);
  if (!m) return null;
  const base = `${m[1]}/src/${m[3]}`;
  for (const ext of SOURCE_CANDIDATES) if (fs.existsSync(base + ext)) return base + ext;
  for (const ext of SOURCE_CANDIDATES) if (fs.existsSync(`${base}/index${ext}`)) return `${base}/index${ext}`;
  return null;
}

function pickExportTarget(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  for (const key of ["source", "default", "import", "module", "require", "node", "browser"]) {
    const picked = pickExportTarget(obj[key]);
    if (picked) return picked;
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === "types") continue;
    const picked = pickExportTarget(value);
    if (picked) return picked;
  }
  return null;
}

function resolveInPackage(root: string, pkg: Package, subpath: string): string | null {
  const dirAbs = path.join(root, pkg.dir);
  const exportsField = pkg.manifest.exports;
  let target: string | null = null;
  if (typeof exportsField === "string") {
    if (subpath === ".") target = exportsField;
  } else if (exportsField && typeof exportsField === "object") {
    const map = exportsField as Record<string, unknown>;
    const keys = Object.keys(map);
    const isSubpathMap = keys.some((k) => k.startsWith("."));
    if (isSubpathMap) {
      target = pickExportTarget(map[subpath]);
      if (!target) {
        for (const key of keys) {
          const star = key.indexOf("*");
          if (star === -1) continue;
          const prefix = key.slice(0, star);
          const suffix = key.slice(star + 1);
          if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= key.length - 1) {
            const wildcard = subpath.slice(prefix.length, subpath.length - suffix.length);
            const picked = pickExportTarget(map[key]);
            if (picked) target = picked.replace("*", wildcard);
            break;
          }
        }
      }
    } else if (subpath === ".") {
      target = pickExportTarget(map);
    }
  }
  if (!target && subpath === ".") {
    target = (pkg.manifest.module as string | undefined) ?? (pkg.manifest.main as string | undefined) ?? null;
  }
  if (!target && subpath !== ".") target = subpath;
  if (!target) {
    for (const ext of SOURCE_CANDIDATES) if (fs.existsSync(path.join(dirAbs, "src", "index" + ext))) return path.join(dirAbs, "src", "index" + ext);
    return null;
  }
  const abs = path.resolve(dirAbs, target);
  const source = builtToSource(abs);
  if (source) return source;
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  for (const ext of SOURCE_CANDIDATES) if (fs.existsSync(abs + ext)) return abs + ext;
  for (const ext of SOURCE_CANDIDATES) if (fs.existsSync(path.join(abs, "index" + ext))) return path.join(abs, "index" + ext);
  return null;
}

const realpathCache = new Map<string, string>();
export function realpath(abs: string): string {
  const hit = realpathCache.get(abs);
  if (hit) return hit;
  let real: string;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    real = abs;
  }
  realpathCache.set(abs, real);
  return real;
}

export function loadWorkspace(start: string): Workspace {
  const root = realpath(findRepoRoot(start));
  const tracked = new Set(gitTrackedFiles(root));

  const packageDirs = [...tracked]
    .filter((f) => path.basename(f) === "package.json" && !f.includes("node_modules/"))
    .map((f) => path.posix.dirname(f))
    .map((d) => (d === "." ? "" : d))
    .sort((a, b) => a.length - b.length);
  const packages: Package[] = packageDirs.map((dir, i) => {
    const manifest = readManifest(path.join(root, dir, "package.json"));
    const name = typeof manifest.name === "string" && manifest.name ? manifest.name : dir || "root";
    return { dir, name, community: i, manifest };
  });
  if (!packages.some((p) => p.dir === "")) {
    packages.unshift({ dir: "", name: "root", community: -2, manifest: {} });
    packages.forEach((p, i) => (p.community = i));
  }
  const byDir = new Map(packages.map((p) => [p.dir, p]));
  const byName = new Map<string, Package>();
  for (const p of packages) if (p.dir !== "" || packages.length === 1) byName.set(p.name, p);

  const tsconfigs = [...tracked].filter(
    (f) => path.basename(f) === "tsconfig.json" && !f.includes("node_modules/"),
  );

  return {
    root,
    tracked,
    packages,
    tsconfigs,
    packageOf(rel: string): Package {
      let dir = path.posix.dirname(rel);
      while (dir && dir !== ".") {
        const p = byDir.get(dir);
        if (p) return p;
        dir = path.posix.dirname(dir);
      }
      return byDir.get("")!;
    },
    toRel(abs: string): string | null {
      const rel = path.relative(root, realpath(abs));
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
      return rel.split(path.sep).join("/");
    },
    resolveWorkspaceSpecifier(spec: string): string | null {
      if (spec.startsWith(".") || spec.startsWith("/")) return null;
      const parts = spec.split("/");
      const nameLen = spec.startsWith("@") ? 2 : 1;
      if (parts.length < nameLen) return null;
      const name = parts.slice(0, nameLen).join("/");
      const pkg = byName.get(name);
      if (!pkg) return null;
      const subpath = parts.length > nameLen ? "./" + parts.slice(nameLen).join("/") : ".";
      return resolveInPackage(root, pkg, subpath);
    },
    sourceForBuilt(abs: string): string | null {
      const real = realpath(abs);
      const rel = path.relative(root, real);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || real.includes("node_modules/")) return null;
      if (tracked.has(rel.split(path.sep).join("/"))) return null;
      return builtToSource(real);
    },
  };
}
