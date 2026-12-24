import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { GraphBuilder, externalNode, normLabel, type GNode, type NodeKind } from "./graph.ts";
import { prepareSvelte, SVELTE_VIRTUAL_SUFFIX, isSvelteVirtual, svelteFromVirtual, type SveltePrepared } from "./svelte.ts";
import type { Project } from "./tsconfig.ts";
import { realpath, type Workspace } from "./workspace.ts";

export interface ExtractContext {
  ws: Workspace;
  graph: GraphBuilder;
  projectDirs: string[]; // repo-relative dirs of every project, used to decide which project owns a file
  extracted: Set<string>; // repo-relative paths already extracted
  svelteCache: Map<string, SveltePrepared | null>;
  log: (msg: string) => void;
}

const COMPONENT_CLASS = "__Component";
const DISPATCH_RELATION = "dispatches_to";

const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export function ownerDirOf(ctx: ExtractContext, rel: string): string | null {
  let best: string | null = null;
  for (const dir of ctx.projectDirs) {
    if (dir === "" || rel.startsWith(dir + "/")) {
      if (best === null || dir.length > best.length) best = dir;
    }
  }
  return best;
}

function pkgFromNodeModulesPath(fileName: string): string | null {
  const idx = fileName.lastIndexOf("node_modules/");
  if (idx === -1) return null;
  const rest = fileName.slice(idx + "node_modules/".length).split("/");
  if (rest[0]?.startsWith("@")) return rest.length > 1 ? `${rest[0]}/${rest[1]}` : rest[0];
  return rest[0] ?? null;
}

function pkgFromSpecifier(spec: string): string {
  if (spec.startsWith("node:")) return spec;
  const parts = spec.split("/");
  if (spec.startsWith("@")) return parts.length > 1 ? `${parts[0]}/${parts[1]}` : spec;
  return parts[0] || spec;
}

function isFunctionLike(node: ts.Node | undefined): boolean {
  return !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node));
}

function nameText(name: ts.PropertyName | ts.BindingName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return null;
}

// Declarations that name a graph node; anonymous wrappers (arrow functions, object literals) take their nearest named ancestor.
function isNamedDecl(node: ts.Node): node is ts.NamedDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isEnumMember(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isBindingElement(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isPropertySignature(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isShorthandPropertyAssignment(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function declName(node: ts.NamedDeclaration): string | null {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  return nameText(node.name as ts.PropertyName | ts.BindingName | undefined);
}

function kindOf(node: ts.NamedDeclaration): NodeKind {
  if (ts.isFunctionDeclaration(node)) return "function";
  if (ts.isClassDeclaration(node)) return "class";
  if (ts.isInterfaceDeclaration(node)) return "interface";
  if (ts.isTypeAliasDeclaration(node)) return "type";
  if (ts.isEnumDeclaration(node)) return "enum";
  if (ts.isEnumMember(node) || ts.isMethodSignature(node) || ts.isPropertySignature(node)) return "member";
  if (ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return "method";
  if (ts.isPropertyDeclaration(node)) return isFunctionLike(node.initializer) ? "method" : "property";
  if (ts.isPropertyAssignment(node)) return isFunctionLike(node.initializer) ? "member" : "property";
  if (ts.isShorthandPropertyAssignment(node)) return "property";
  if (ts.isVariableDeclaration(node)) return isFunctionLike(node.initializer) ? "function" : "variable";
  return "variable";
}

function isModuleLevel(node: ts.Node): boolean {
  let p: ts.Node | undefined = node.parent;
  while (p && (ts.isVariableDeclarationList(p) || ts.isVariableStatement(p))) p = p.parent;
  return !!p && ts.isSourceFile(p);
}

interface FileInfo {
  rel: string; // repo-relative path shown as source_file
  fileNodeId: string;
  virtual: boolean;
}

export function extractProject(ctx: ExtractContext, project: Project, orphanFiles?: string[]): { files: number } {
  const { ws, graph } = ctx;
  const projectDirRel = ws.toRel(project.dir) ?? "";

  const ownedSvelte: string[] = [];
  if (!orphanFiles) {
    for (const rel of ws.tracked) {
      if (!rel.endsWith(".svelte")) continue;
      if (projectDirRel && !rel.startsWith(projectDirRel + "/")) continue;
      if (ownerDirOf(ctx, rel) !== projectDirRel) continue;
      if (ctx.extracted.has(rel)) continue;
      ownedSvelte.push(path.join(ws.root, rel) + SVELTE_VIRTUAL_SUFFIX);
    }
  } else {
    for (const rel of orphanFiles) if (rel.endsWith(".svelte")) ownedSvelte.push(path.join(ws.root, rel) + SVELTE_VIRTUAL_SUFFIX);
  }

  const options: ts.CompilerOptions = { ...project.options };
  const baseHost = ts.createCompilerHost(options, true);
  const resolutionCache = ts.createModuleResolutionCache(baseHost.getCurrentDirectory(), baseHost.getCanonicalFileName, options);
  const resolvedModules = new Map<string, string | null>();
  const virtualText = new Map<string, string>();

  const svelteText = (virtualName: string): string => {
    const hit = virtualText.get(virtualName);
    if (hit !== undefined) return hit;
    const sveltePath = svelteFromVirtual(virtualName);
    let prepared: SveltePrepared | null = null;
    try {
      prepared = prepareSvelte(fs.readFileSync(sveltePath, "utf8"), sveltePath);
    } catch {
      prepared = null;
    }
    ctx.svelteCache.set(sveltePath, prepared);
    const text = `${prepared?.script ?? ""}\nexport default class ${COMPONENT_CLASS} {}\n`;
    virtualText.set(virtualName, text);
    return text;
  };

  const pathsBase = ((options as { pathsBasePath?: string }).pathsBasePath as string | undefined) ?? options.baseUrl ?? project.dir;
  const resolveLocalSpecifier = (spec: string, containingFile: string): string | null => {
    if (spec.startsWith(".")) return path.resolve(path.dirname(containingFile), spec);
    if (spec.startsWith("/")) return spec;
    for (const [pattern, targets] of Object.entries(options.paths ?? {})) {
      const star = pattern.indexOf("*");
      if (star === -1) {
        if (spec !== pattern) continue;
        for (const t of targets) {
          const cand = path.resolve(pathsBase, t);
          if (fs.existsSync(cand)) return cand;
        }
        continue;
      }
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (!spec.startsWith(prefix) || !spec.endsWith(suffix) || spec.length < prefix.length + suffix.length) continue;
      const wildcard = spec.slice(prefix.length, spec.length - suffix.length);
      for (const t of targets) {
        const cand = path.resolve(pathsBase, t.replace("*", wildcard));
        if (fs.existsSync(cand)) return cand;
      }
    }
    return null;
  };

  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (f) => (isSvelteVirtual(f) ? fs.existsSync(svelteFromVirtual(f)) : baseHost.fileExists(f)),
    readFile: (f) => (isSvelteVirtual(f) ? svelteText(f) : baseHost.readFile(f)),
    getSourceFile: (f, languageVersion, onError, shouldCreate) => {
      if (!isSvelteVirtual(f)) return baseHost.getSourceFile(f, languageVersion, onError, shouldCreate);
      if (!fs.existsSync(svelteFromVirtual(f))) return undefined;
      return ts.createSourceFile(f, svelteText(f), languageVersion, true, ts.ScriptKind.TS);
    },
    resolveModuleNameLiterals: (literals, containingFile, redirected, opts, containingSourceFile) =>
      literals.map((lit) => {
        const spec = lit.text;
        const key = `${containingFile}\u0000${spec}`;
        if (spec.endsWith(".svelte")) {
          const abs = resolveLocalSpecifier(spec, containingFile);
          if (abs && fs.existsSync(abs)) {
            resolvedModules.set(key, abs + SVELTE_VIRTUAL_SUFFIX);
            return {
              resolvedModule: {
                resolvedFileName: abs + SVELTE_VIRTUAL_SUFFIX,
                extension: ts.Extension.Ts,
                isExternalLibraryImport: false,
                resolvedUsingTsExtension: false,
              },
            };
          }
        }
        const mode = ts.getModeForUsageLocation(containingSourceFile, lit, opts);
        const result = ts.resolveModuleName(spec, containingFile, opts, baseHost, resolutionCache, redirected, mode);
        const resolvedFile = result.resolvedModule?.resolvedFileName;
        const source = (resolvedFile ? ws.sourceForBuilt(resolvedFile) : null) ?? (!resolvedFile || resolvedFile.includes("node_modules/") ? ws.resolveWorkspaceSpecifier(spec) : null);
        if (source && source !== resolvedFile) {
          resolvedModules.set(key, source);
          return {
            resolvedModule: {
              resolvedFileName: source,
              extension: source.endsWith(".tsx") ? ts.Extension.Tsx : source.endsWith(".ts") ? ts.Extension.Ts : source.endsWith(".mts") ? ts.Extension.Mts : ts.Extension.Js,
              isExternalLibraryImport: false,
              resolvedUsingTsExtension: false,
            },
          };
        }
        resolvedModules.set(key, resolvedFile ?? null);
        return result;
      }),
  };

  const rootNames = [...project.fileNames, ...ownedSvelte];
  const program = ts.createProgram(rootNames, options, host);
  const checker = program.getTypeChecker();

  const nodeIdByDecl = new WeakMap<ts.Node, string | null>();
  const fileInfoBySf = new WeakMap<ts.SourceFile, FileInfo | null>();

  const fileInfo = (sf: ts.SourceFile): FileInfo | null => {
    const hit = fileInfoBySf.get(sf);
    if (hit !== undefined) return hit;
    let info: FileInfo | null = null;
    const virtual = isSvelteVirtual(sf.fileName);
    const abs = virtual ? svelteFromVirtual(sf.fileName) : sf.fileName;
    const rel = ws.toRel(abs);
    const inNodeModules = sf.fileName.includes("node_modules/") || realpath(abs).includes("node_modules/");
    if (rel && !inNodeModules && ws.tracked.has(rel)) {
      info = { rel, fileNodeId: rel, virtual };
    }
    fileInfoBySf.set(sf, info);
    return info;
  };

  const lineOf = (sf: ts.SourceFile, pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const ensureFileNode = (sf: ts.SourceFile, info: FileInfo): string => {
    if (!graph.hasNode(info.fileNodeId)) {
      const pkg = ws.packageOf(info.rel);
      const label = path.posix.basename(info.rel);
      graph.addNode({
        id: info.fileNodeId,
        label,
        norm_label: normLabel(label),
        qualified: info.rel,
        kind: info.virtual ? "component" : "file",
        file_type: "code",
        source_file: info.rel,
        source_location: "L1",
        end_line: lineOf(sf, sf.end),
        community: pkg.community,
        community_name: pkg.name,
      });
    }
    return info.fileNodeId;
  };

  const externalIdForFile = (fileName: string): string | null => {
    if (/\/typescript\/lib\/lib\./.test(fileName)) return null;
    let pkg = pkgFromNodeModulesPath(fileName) ?? pkgFromNodeModulesPath(realpath(fileName));
    if (!pkg) return null;
    if (pkg.startsWith("@types/")) pkg = pkg.slice("@types/".length).replace("__", "/");
    graph.addNode(externalNode(pkg));
    return `ref:${pkg}`;
  };

  // Node id for a declaration, creating the node and its containment chain on first sight.
  const nodeFor = (decl: ts.Node | undefined): string | null => {
    if (!decl) return null;
    const cached = nodeIdByDecl.get(decl);
    if (cached !== undefined) return cached;
    let result: string | null = null;
    const sf = decl.getSourceFile();
    const info = fileInfo(sf);
    if (!info) {
      result = sf.isDeclarationFile || sf.fileName.includes("node_modules/") ? externalIdForFile(sf.fileName) : null;
      nodeIdByDecl.set(decl, result);
      return result;
    }
    const fileId = ensureFileNode(sf, info);

    const chain: ts.NamedDeclaration[] = [];
    for (let n: ts.Node | undefined = decl; n && !ts.isSourceFile(n); n = n.parent) {
      if (isNamedDecl(n) && declName(n) !== null) chain.push(n);
    }
    if (chain.length === 0) {
      nodeIdByDecl.set(decl, fileId);
      return fileId;
    }
    const innermost = chain[0]!;
    if (info.virtual && ts.isClassDeclaration(innermost) && declName(innermost) === COMPONENT_CLASS) {
      nodeIdByDecl.set(decl, fileId);
      return fileId;
    }

    let parentId = fileId;
    let qualified = "";
    for (let i = chain.length - 1; i >= 0; i--) {
      const d = chain[i]!;
      const name = declName(d)!;
      qualified = qualified ? `${qualified}.${name}` : name;
      const id = `${info.rel}#${qualified}`;
      if (!graph.hasNode(id)) {
        const pkg = ws.packageOf(info.rel);
        const start = lineOf(sf, d.getStart(sf));
        const node: GNode = {
          id,
          label: name,
          norm_label: normLabel(name),
          qualified,
          kind: kindOf(d),
          file_type: "code",
          source_file: info.rel,
          source_location: `L${start}`,
          end_line: lineOf(sf, d.end),
          community: pkg.community,
          community_name: pkg.name,
        };
        graph.addNode(node);
        graph.addEdge({
          source: parentId,
          target: id,
          relation: "contains",
          confidence: "EXTRACTED",
          confidence_score: 1,
          source_file: info.rel,
          source_location: `L${start}`,
        });
      }
      nodeIdByDecl.set(d, id);
      parentId = id;
    }
    result = parentId;
    nodeIdByDecl.set(decl, result);
    return result;
  };

  const resolveSymbol = (sym: ts.Symbol | undefined): ts.Symbol | undefined => {
    if (!sym) return undefined;
    if (sym.flags & ts.SymbolFlags.Alias) {
      try {
        const target = checker.getAliasedSymbol(sym);
        if (target && target.flags !== ts.SymbolFlags.None && target.declarations?.length) return target;
      } catch {
        return sym;
      }
    }
    return sym;
  };

  // An alias whose target never resolved points at the module it was imported from.
  const unresolvedAliasTarget = (decl: ts.Node): string | null => {
    for (let n: ts.Node | undefined = decl; n && !ts.isSourceFile(n); n = n.parent) {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)) {
        return moduleTarget(n.getSourceFile(), n.moduleSpecifier);
      }
    }
    return null;
  };

  const isAliasDecl = (decl: ts.Node): boolean =>
    ts.isImportSpecifier(decl) || ts.isImportClause(decl) || ts.isNamespaceImport(decl) || ts.isExportSpecifier(decl) || ts.isImportEqualsDeclaration(decl);

  const targetForSymbol = (sym: ts.Symbol | undefined): string | null => {
    const s = resolveSymbol(sym);
    const decl = s?.declarations?.[0];
    if (!decl) return null;
    if (isAliasDecl(decl)) return unresolvedAliasTarget(decl);
    return nodeFor(decl);
  };

  const moduleTarget = (sf: ts.SourceFile, spec: ts.StringLiteralLike): string | null => {
    const fileName = resolvedModules.get(`${sf.fileName}\u0000${spec.text}`);
    if (fileName) {
      const target = program.getSourceFile(fileName);
      if (target) {
        const info = fileInfo(target);
        if (info) return ensureFileNode(target, info);
      }
      const ext = externalIdForFile(fileName);
      if (ext) return ext;
    }
    // A local path with no file node (stylesheet, image, generated file) is not a package.
    if (resolveLocalSpecifier(spec.text, sf.fileName)) return null;
    const pkg = pkgFromSpecifier(spec.text);
    graph.addNode(externalNode(pkg));
    return `ref:${pkg}`;
  };

  // The nearest enclosing declaration that owns an edge's source side.
  const ownerOf = (node: ts.Node, fileId: string): string => {
    for (let n: ts.Node | undefined = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
      if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) {
        if (ts.isMethodDeclaration(n) && ts.isObjectLiteralExpression(n.parent) && nodeIdByDecl.get(n) === undefined) continue;
        return nodeFor(n) ?? fileId;
      }
      if (ts.isPropertyDeclaration(n) && isFunctionLike(n.initializer)) return nodeFor(n) ?? fileId;
      if (ts.isPropertyAssignment(n) && nodeIdByDecl.get(n)) return nodeIdByDecl.get(n)!;
      if (ts.isVariableDeclaration(n) && isFunctionLike(n.initializer) && isModuleLevel(n)) return nodeFor(n) ?? fileId;
      if (ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n)) return nodeFor(n) ?? fileId;
    }
    return fileId;
  };

  const addEdge = (source: string, target: string | null, relation: string, info: FileInfo, line: number, confidence: "EXTRACTED" | "INFERRED" = "EXTRACTED", score = 1): void => {
    if (!target || target === source) return;
    graph.addEdge({ source, target, relation, confidence, confidence_score: score, source_file: info.rel, source_location: `L${line}` });
  };

  const declareNodes = (sf: ts.SourceFile): void => {
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) {
        nodeFor(node);
      }
      if (ts.isVariableDeclaration(node) && isModuleLevel(node)) {
        if (ts.isIdentifier(node.name)) nodeFor(node);
        else if (ts.isObjectBindingPattern(node.name) || ts.isArrayBindingPattern(node.name)) {
          for (const el of node.name.elements) if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) nodeFor(el);
        }
      }
      if (ts.isClassDeclaration(node)) {
        for (const m of node.members) if (isNamedDecl(m) && declName(m) !== null) nodeFor(m);
      }
      if (ts.isInterfaceDeclaration(node)) {
        for (const m of node.members) if (isNamedDecl(m) && declName(m) !== null) nodeFor(m);
      }
      if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
        for (const m of node.type.members) if (isNamedDecl(m) && declName(m) !== null) nodeFor(m);
      }
      if (ts.isEnumDeclaration(node)) {
        for (const m of node.members) nodeFor(m);
      }
      if (ts.isSourceFile(node) || ts.isModuleBlock(node) || ts.isModuleDeclaration(node)) ts.forEachChild(node, visit);
    };
    visit(sf);
  };

  const workspaceTypeDecl = (type: ts.Type): ts.Node | null => {
    const sym = type.aliasSymbol ?? type.getSymbol();
    const decl = sym?.declarations?.[0];
    if (!decl) return null;
    const target = ts.isTypeAliasDeclaration(decl) ? decl.type : decl;
    if (!ts.isInterfaceDeclaration(target) && !ts.isTypeLiteralNode(target) && !ts.isClassDeclaration(target)) return null;
    return fileInfo(decl.getSourceFile()) ? decl : null;
  };

  const dispatchPass = (sf: ts.SourceFile, info: FileInfo): void => {
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        let ctype: ts.Type | undefined;
        try {
          ctype = checker.getContextualType(node)?.getNonNullableType();
        } catch {
          ctype = undefined;
        }
        if (ctype && !ctype.isUnion() && workspaceTypeDecl(ctype)) {
          for (const prop of node.properties) {
            if (!isNamedDecl(prop)) continue;
            const name = declName(prop);
            if (!name) continue;
            const fnValued = ts.isMethodDeclaration(prop) || (ts.isPropertyAssignment(prop) && isFunctionLike(prop.initializer)) || ts.isShorthandPropertyAssignment(prop);
            if (!fnValued) continue;
            const ifaceProp = checker.getPropertyOfType(ctype, name);
            const ifaceDecl = ifaceProp?.declarations?.[0];
            if (!ifaceDecl || ifaceDecl === prop) continue;
            const ifaceId = nodeFor(ifaceDecl);
            if (!ifaceId || ifaceId.startsWith("ref:")) continue;
            const implId = ts.isShorthandPropertyAssignment(prop) ? targetForSymbol(checker.getShorthandAssignmentValueSymbol(prop)) : nodeFor(prop);
            if (!implId) continue;
            addEdge(ifaceId, implId, DISPATCH_RELATION, info, lineOf(sf, prop.getStart(sf)), "INFERRED", 0.85);
          }
        }
      }
      if (ts.isClassDeclaration(node) && node.heritageClauses) {
        for (const clause of node.heritageClauses) {
          if (clause.token !== ts.SyntaxKind.ImplementsKeyword) continue;
          for (const typeNode of clause.types) {
            const itype = checker.getTypeAtLocation(typeNode);
            for (const m of node.members) {
              if (!isNamedDecl(m)) continue;
              const name = declName(m);
              if (!name) continue;
              const ifaceDecl = checker.getPropertyOfType(itype, name)?.declarations?.[0];
              const ifaceId = ifaceDecl ? nodeFor(ifaceDecl) : null;
              if (!ifaceId || ifaceId.startsWith("ref:")) continue;
              addEdge(ifaceId, nodeFor(m), DISPATCH_RELATION, info, lineOf(sf, m.getStart(sf)), "INFERRED", 0.85);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  };

  const edgePass = (sf: ts.SourceFile, info: FileInfo, fileId: string): void => {
    const consumed = new Set<ts.Node>();

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const line = lineOf(sf, node.getStart(sf));
        const clause = node.importClause;
        if (!clause) {
          addEdge(fileId, moduleTarget(sf, node.moduleSpecifier), "imports", info, line);
          return;
        }
        if (clause.name) {
          consumed.add(clause.name);
          addEdge(fileId, targetForSymbol(checker.getSymbolAtLocation(clause.name)) ?? moduleTarget(sf, node.moduleSpecifier), "imports", info, line);
        }
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          consumed.add(bindings.name);
          addEdge(fileId, moduleTarget(sf, node.moduleSpecifier), "imports", info, line);
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            consumed.add(el.name);
            if (el.propertyName) consumed.add(el.propertyName);
            addEdge(fileId, targetForSymbol(checker.getSymbolAtLocation(el.name)) ?? moduleTarget(sf, node.moduleSpecifier), "imports", info, line);
          }
        }
        return;
      }
      if (ts.isExportDeclaration(node)) {
        const line = lineOf(sf, node.getStart(sf));
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          if (node.exportClause && ts.isNamedExports(node.exportClause)) {
            for (const el of node.exportClause.elements) {
              consumed.add(el.name);
              if (el.propertyName) consumed.add(el.propertyName);
              addEdge(fileId, targetForSymbol(checker.getSymbolAtLocation(el.name)) ?? moduleTarget(sf, node.moduleSpecifier), "re_exports", info, line);
            }
          } else {
            addEdge(fileId, moduleTarget(sf, node.moduleSpecifier), "re_exports", info, line);
          }
        } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            consumed.add(el.name);
            if (el.propertyName) consumed.add(el.propertyName);
          }
        }
        return;
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) addEdge(fileId, moduleTarget(sf, arg), "dynamic_import", info, lineOf(sf, node.getStart(sf)));
        node.arguments.forEach(visit);
        return;
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
        const callee = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
        const nameNode = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isIdentifier(callee) ? callee : null;
        let target: string | null = null;
        try {
          const sig = checker.getResolvedSignature(node);
          const decl = sig?.declaration;
          if (decl && !ts.isJSDocSignature(decl) && !isAliasDecl(decl)) target = nodeFor(decl);
        } catch {
          target = null;
        }
        if (!target && nameNode) target = targetForSymbol(checker.getSymbolAtLocation(nameNode));
        if (nameNode) consumed.add(nameNode);
        if (target && !target.startsWith("ref:")) addEdge(ownerOf(node, fileId), target, "calls", info, lineOf(sf, node.getStart(sf)));
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName;
        const isIntrinsic = ts.isIdentifier(tag) && /^[a-z]/.test(tag.text);
        if (!isIntrinsic) {
          const nameNode = ts.isPropertyAccessExpression(tag) ? tag.name : tag;
          consumed.add(nameNode);
          addEdge(ownerOf(node, fileId), targetForSymbol(checker.getSymbolAtLocation(nameNode)), "renders", info, lineOf(sf, node.getStart(sf)));
        }
      }
      if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.heritageClauses) {
        const selfId = nodeFor(node) ?? fileId;
        for (const clause of node.heritageClauses) {
          const relation = clause.token === ts.SyntaxKind.ImplementsKeyword ? "implements" : "extends";
          for (const typeNode of clause.types) {
            const expr = typeNode.expression;
            const nameNode = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
            consumed.add(nameNode);
            addEdge(selfId, targetForSymbol(checker.getSymbolAtLocation(nameNode)), relation, info, lineOf(sf, typeNode.getStart(sf)));
          }
        }
      }
      if (ts.isIdentifier(node) && !consumed.has(node)) {
        const parent = node.parent;
        const isDeclName = parent && isNamedDecl(parent) && (parent as ts.NamedDeclaration).name === node;
        const isParam = parent && (ts.isParameter(parent) || ts.isTypeParameterDeclaration(parent));
        const isLabel = parent && (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent));
        const isObjectKey = parent && ts.isPropertyAssignment(parent) && parent.name === node;
        if (!isDeclName && !isParam && !isLabel && !isObjectKey) {
          const sym = resolveSymbol(checker.getSymbolAtLocation(node));
          const decl = sym?.declarations?.[0];
          if (decl && decl.getSourceFile() !== sf && !isAliasDecl(decl)) {
            const target = nodeFor(decl);
            if (target && !target.startsWith("ref:")) addEdge(ownerOf(node, fileId), target, "references", info, lineOf(sf, node.getStart(sf)));
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  };

  const svelteRenders = (sf: ts.SourceFile, info: FileInfo, fileId: string): void => {
    const prepared = ctx.svelteCache.get(svelteFromVirtual(sf.fileName));
    if (!prepared || prepared.components.length === 0) return;
    const bindings = new Map<string, ts.Identifier>();
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause) continue;
      const clause = st.importClause;
      if (clause.name) bindings.set(clause.name.text, clause.name);
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) bindings.set(el.name.text, el.name);
      }
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bindings.set(clause.namedBindings.name.text, clause.namedBindings.name);
    }
    for (const use of prepared.components) {
      const binding = bindings.get(use.name);
      if (!binding) continue;
      addEdge(fileId, targetForSymbol(checker.getSymbolAtLocation(binding)), "renders", info, use.line);
    }
  };

  let files = 0;
  for (const sf of program.getSourceFiles()) {
    const info = fileInfo(sf);
    if (!info) continue;
    if (ctx.extracted.has(info.rel)) continue;
    if (orphanFiles) {
      if (!orphanFiles.includes(info.rel)) continue;
    } else if (ownerDirOf(ctx, info.rel) !== projectDirRel) {
      continue;
    }
    ctx.extracted.add(info.rel);
    files++;
    const fileId = ensureFileNode(sf, info);
    declareNodes(sf);
    dispatchPass(sf, info);
    edgePass(sf, info, fileId);
    if (info.virtual) svelteRenders(sf, info, fileId);
  }
  return { files };
}

export function isSourceRel(rel: string): boolean {
  return SOURCE_EXT.test(rel) || rel.endsWith(".svelte");
}
