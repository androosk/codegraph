import { parse } from "svelte/compiler";

export interface SvelteComponentUse {
  name: string; // base identifier, `Foo` for `<Foo.Bar>`
  line: number;
}

export interface SveltePrepared {
  // Source with everything outside <script> blocks blanked, so TypeScript line numbers equal the .svelte file's.
  script: string;
  components: SvelteComponentUse[];
}

interface Span {
  start: number;
  end: number;
}

function lineAt(src: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

function blankOutside(src: string, keep: Span[]): string {
  const out: string[] = [];
  let cursor = 0;
  const sorted = [...keep].sort((a, b) => a.start - b.start);
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  for (const span of sorted) {
    out.push(blank(src.slice(cursor, span.start)));
    out.push(src.slice(span.start, span.end));
    cursor = span.end;
  }
  out.push(blank(src.slice(cursor)));
  return out.join("");
}

interface AstNode {
  type?: string;
  name?: string;
  start?: number;
  [key: string]: unknown;
}

function collectComponents(node: unknown, src: string, out: SvelteComponentUse[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) collectComponents(child, src, out);
    return;
  }
  const n = node as AstNode;
  if ((n.type === "Component" || n.type === "SvelteSelf") && typeof n.name === "string") {
    const base = n.name.split(".")[0]!;
    out.push({ name: base, line: lineAt(src, n.start ?? 0) });
  }
  for (const key of Object.keys(n)) {
    if (key === "parent" || key === "metadata" || key === "loc") continue;
    collectComponents(n[key], src, out);
  }
}

export function prepareSvelte(src: string, filename: string): SveltePrepared | null {
  let ast: { instance?: { content: Span } | null; module?: { content: Span } | null; fragment?: unknown };
  try {
    ast = parse(src, { modern: true, filename }) as unknown as typeof ast;
  } catch {
    return null;
  }
  const spans: Span[] = [];
  if (ast.module) spans.push(ast.module.content);
  if (ast.instance) spans.push(ast.instance.content);
  const components: SvelteComponentUse[] = [];
  collectComponents(ast.fragment, src, components);
  return { script: blankOutside(src, spans), components };
}

export const SVELTE_VIRTUAL_SUFFIX = ".__codegraph.ts";

export function isSvelteVirtual(fileName: string): boolean {
  return fileName.endsWith(SVELTE_VIRTUAL_SUFFIX);
}

export function svelteFromVirtual(fileName: string): string {
  return fileName.slice(0, -SVELTE_VIRTUAL_SUFFIX.length);
}
