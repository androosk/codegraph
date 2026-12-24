#!/usr/bin/env node
import { parseArgs } from "node:util";
import { build } from "./build.ts";
import { loadGraph, statsReport } from "./stats.ts";

const USAGE = `codegraph <command>

  build <repo> [--out <dir>] [--quiet]   write <repo>/graphify-out/graph.json
  stats <repo | graph.json>              summarize a graph
`;

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }
  if (command === "build") {
    const { values, positionals } = parseArgs({ args: rest, options: { out: { type: "string" }, quiet: { type: "boolean" } }, allowPositionals: true });
    const repo = positionals[0] ?? ".";
    const log = values.quiet ? () => {} : (msg: string) => process.stderr.write(msg + "\n");
    const summary = build(repo, { out: values.out, log });
    process.stdout.write(
      `${summary.outFile}: ${summary.nodes} nodes, ${summary.edges} edges from ${summary.files} files (${summary.projects} projects) at ${summary.builtAtCommit.slice(0, 9)} in ${summary.seconds.toFixed(1)}s\n`,
    );
    return 0;
  }
  if (command === "stats") {
    const target = rest[0] ?? ".";
    process.stdout.write(statsReport(loadGraph(target)) + "\n");
    return 0;
  }
  process.stderr.write(`unknown command: ${command}\n${USAGE}`);
  return 1;
}

process.exitCode = main(process.argv.slice(2));
