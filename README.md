# codegraph

Type-resolved code graph for TypeScript and Svelte repos. It writes `graphify-out/graph.json` in the format
[graphify](https://github.com/Graphify-Labs/graphify) uses, so tools that read graphify's graph can read this
one too. One of them is `blast_radius.py` in [claude-harness](https://github.com/androosk/claude-harness),
which lists what a code change can affect during a review.

Edges come from the TypeScript checker, not from name matching: a call to `library.books.getById(id)`
resolves to `BookStore.getById`, and that interface member dispatches to the adapter object that
implements it. Svelte components are parsed with the Svelte 5 compiler; template component usage becomes
`renders` edges and `.svelte` imports resolve through barrel files such as `$lib/index.ts`.

## Usage

Requires Node 22.18 or newer (runs the TypeScript sources directly) and the target repo's `node_modules`
installed, because resolution follows the same symlinks the compiler does. The target repo needs at least
one commit.

Run it from a clone. It does not work as an installed npm package, because Node does not run TypeScript
files from inside `node_modules`.

```
npm install                                   # once, in this repo
node src/cli.ts build <repo> [--out <dir>]    # writes <repo>/graphify-out/graph.json (or <dir>/graph.json)
node src/cli.ts stats <repo | graph.json>     # node kinds, relations, confidence, hubs, communities
npm test                                      # builds a small fixture repo in a temp dir and checks its graph
npm run typecheck
```

`build` overwrites an existing `graphify-out/graph.json`, including one graphify wrote. Pass `--out` to build
somewhere else while comparing.

Small repos build in a second or two. A large monorepo can run past Node's default memory limit; if the build
stops with "heap out of memory", give it more with `node --max-old-space-size=8192 src/cli.ts build <repo>`.
A 6,000-file monorepo takes about two and a half minutes that way.

## What goes in the graph

Every git-tracked file is a candidate. Code files are extracted through each `tsconfig.json` in the repo
(solution-style configs follow their `references`; SvelteKit apps without a generated
`.svelte-kit/tsconfig.json` get the `$lib` alias and include list synthesized). Files no tsconfig covers
are extracted with default options so nothing tracked is missing from the graph.

Nodes: one per file (`file`, `component` for `.svelte`, `document` for markdown) and one per named
declaration: functions, classes and their members, interfaces and type-literal aliases and their members,
enums and members, module-level variables, and object-literal members that implement a workspace interface
(for example `createFileStore.getById`). External packages are single `ref:<package>` nodes.

Edges, all directed source to target:

| relation | from | to |
|---|---|---|
| `contains` | file or parent declaration | declaration |
| `imports`, `re_exports`, `dynamic_import` | file | imported symbol, or module file when the symbol does not resolve |
| `calls` | nearest enclosing named declaration | resolved signature's declaration (functions, methods, constructors, interface members) |
| `references` | nearest enclosing named declaration | a declaration in another file used as a value or type |
| `extends`, `implements` | class or interface | base |
| `dispatches_to` | interface or type member | each implementing class method or object-literal member (INFERRED, 0.85 / 0.75 / 0.65 by implementer count) |
| `renders` | component or JSX owner | component rendered |
| `references` (markdown) | markdown file | file paths and backticked identifiers it names (EXTRACTED for paths, INFERRED 0.6 for identifiers) |

Calls into external packages are not recorded; the file-level `imports` edge already says the file uses
the package. Workspace packages whose `exports` point at `dist/` are redirected to `src/`, so built output
never appears as a dependency.

Community is the workspace package (nearest `package.json`), named by the package name.

## Schema contract

These are the fields a reader can rely on:

- top level: `directed`, `nodes`, `links`, `built_at_commit` (40-hex, the HEAD the graph was built at)
- node: `id`, `label` (bare symbol name, or the file basename for files), `norm_label` (lowercased label),
  `source_file` (repo-relative, forward slashes), `source_location` (`L<line>`), `community`
- edge: `source`, `target`, `relation`, `confidence` (`EXTRACTED` or `INFERRED`), `source_location`

Extra fields: `qualified` (`BookStore.getById`), `kind`, `end_line`, `community_name`, `confidence_score`,
`weight` (how many sites produced the edge), `type: "external"`.

Node ids are `<repo-relative file>#<symbol path>`, so they are stable across line changes and two graphs
of different commits can be diffed by id.

## Using it with graphify

graphify's `query`, `explain` and `path` commands read this file unchanged. To switch a repo over, run
`node <this repo>/src/cli.ts build <repo>` wherever you run `graphify update <repo>`. The graph is directed,
so `graphify path` follows edge direction unless given `--undirected`.

## Known gaps

- Svelte template expressions other than component tags are not walked, so a function called only from
  markup has no `calls` edge from the component. Its `imports` edge is still there.
- SvelteKit virtual modules (`$app/*`, `$env/*`) are externals, and generated `./$types` imports are absent.
- Stylesheets, images, `.sql` and `.yml` files have no nodes, so importing one adds no edge.
- `jsconfig.json` is not read, so path aliases in a JavaScript-only repo do not resolve.
- No incremental mode: every build is a full build.

## License

MIT
