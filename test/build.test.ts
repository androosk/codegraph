import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { build } from "../src/build.ts";
import type { GEdge, GraphJson } from "../src/graph.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "mini");

let repo: string;
let graph: GraphJson;

function git(args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { cwd: repo, stdio: "ignore" });
}

function link(from: string, to: string): void {
  fs.mkdirSync(path.dirname(from), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(from), to), from, "dir");
}

function edges(relation: string, source?: string, target?: string): GEdge[] {
  return graph.links.filter((e) => e.relation === relation && (!source || e.source === source) && (!target || e.target === target));
}

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-mini-"));
  fs.cpSync(FIXTURE, repo, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "fixture"]);
  link(path.join(repo, "packages/files/node_modules/@mini/core"), path.join(repo, "packages/core"));
  link(path.join(repo, "apps/web/node_modules/@mini/core"), path.join(repo, "packages/core"));
  link(path.join(repo, "apps/web/node_modules/@mini/files"), path.join(repo, "packages/files"));
  const summary = build(repo, { out: path.join(repo, "graphify-out") });
  graph = JSON.parse(fs.readFileSync(summary.outFile, "utf8")) as GraphJson;
});

after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("graph shape", () => {
  it("is a directed node-link graph stamped with the commit", () => {
    assert.equal(graph.directed, true);
    assert.match(graph.built_at_commit, /^[0-9a-f]{40}$/);
    assert.ok(graph.nodes.length > 10);
  });

  it("names nodes by file and symbol path with bare labels", () => {
    const n = graph.nodes.find((x) => x.id === "packages/core/src/ports.ts#BookStore.getById");
    assert.ok(n, "interface member node");
    assert.equal(n.label, "getById");
    assert.equal(n.norm_label, "getbyid");
    assert.equal(n.qualified, "BookStore.getById");
    assert.equal(n.kind, "member");
    assert.equal(n.source_file, "packages/core/src/ports.ts");
    assert.equal(n.source_location, "L2");
    assert.equal(n.community_name, "@mini/core");
  });

  it("gives every file a node contained by nothing and containing its declarations", () => {
    assert.ok(graph.nodes.find((x) => x.id === "packages/files/src/adapter.ts" && x.kind === "file"));
    assert.equal(edges("contains", "packages/files/src/adapter.ts", "packages/files/src/adapter.ts#createFileStore").length, 1);
  });

  it("adds external nodes only for packages, not for local stylesheets", () => {
    assert.ok(graph.nodes.find((n) => n.id === "apps/web/src/routes/+layout.svelte"));
    const externals = graph.nodes.filter((n) => n.type === "external").map((n) => n.id);
    assert.deepEqual(externals, ["ref:node:fs"]);
  });
});

describe("edges", () => {
  it("resolves a call through a typed port to the interface member", () => {
    const e = edges("calls", "apps/web/src/lib/service.ts#loadBook", "packages/core/src/ports.ts#BookStore.getById");
    assert.equal(e.length, 1);
    assert.equal(e[0]!.confidence, "EXTRACTED");
    assert.equal(e[0]!.source_location, "L6");
  });

  it("dispatches an interface member to both its object-literal and class implementers", () => {
    const targets = edges("dispatches_to", "packages/core/src/ports.ts#BookStore.getById").map((e) => e.target).sort();
    assert.deepEqual(targets, [
      "packages/files/src/adapter.ts#CachedStore.getById",
      "packages/files/src/adapter.ts#createFileStore.getById",
    ]);
    for (const e of edges("dispatches_to", "packages/core/src/ports.ts#BookStore.getById")) {
      assert.equal(e.confidence, "INFERRED");
      assert.equal(e.confidence_score, 0.75);
    }
  });

  it("attributes calls inside an implementing property to that property", () => {
    assert.equal(edges("calls", "packages/files/src/adapter.ts#createFileStore.getById", "packages/files/src/adapter.ts#readRecord").length, 1);
    assert.equal(edges("calls", "packages/files/src/adapter.ts#createFileStore.update", "packages/core/src/index.ts#describeFormat").length, 1);
  });

  it("records imports to the resolved symbol across workspace packages", () => {
    assert.equal(edges("imports", "packages/files/src/adapter.ts", "packages/core/src/ports.ts#BookStore").length, 1);
    assert.equal(edges("imports", "packages/files/src/adapter.ts", "ref:node:fs").length, 1);
    assert.ok(graph.nodes.find((n) => n.id === "ref:node:fs" && n.type === "external"));
  });

  it("follows a Svelte component through a $lib barrel re-export", () => {
    assert.equal(edges("re_exports", "apps/web/src/lib/index.ts", "apps/web/src/lib/components/Button.svelte").length, 1);
    assert.equal(edges("imports", "apps/web/src/routes/+page.svelte", "apps/web/src/lib/components/Button.svelte").length, 1);
    assert.equal(edges("renders", "apps/web/src/routes/+page.svelte", "apps/web/src/lib/components/Button.svelte").length, 1);
    assert.equal(edges("renders", "apps/web/src/routes/+page.svelte")[0]!.source_location, "L11");
  });

  it("keeps Svelte script declarations on the component's own lines", () => {
    const refresh = graph.nodes.find((n) => n.id === "apps/web/src/routes/+page.svelte#refresh");
    assert.ok(refresh);
    assert.equal(refresh.source_location, "L6");
    assert.equal(edges("calls", "apps/web/src/routes/+page.svelte#refresh", "apps/web/src/lib/service.ts#loadBook").length, 1);
  });

  it("links class heritage", () => {
    assert.equal(edges("implements", "packages/files/src/adapter.ts#CachedStore", "packages/core/src/ports.ts#BookStore").length, 1);
  });

  it("links markdown mentions to symbols and files", () => {
    assert.equal(edges("references", "README.md", "packages/core/src/ports.ts#BookStore").length, 1);
    assert.equal(edges("references", "README.md", "packages/files/src/adapter.ts#createFileStore").length, 1);
    assert.equal(edges("references", "README.md", "packages/files/src/adapter.ts").length, 1);
    assert.equal(edges("references", "README.md", "packages/core/README.md").length, 1);
    assert.equal(edges("references", "packages/core/README.md", "packages/core/src/ports.ts").length, 1);
  });
});
