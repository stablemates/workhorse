import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { canonicalSource } from "./custom-validation.js";

/**
 * Read the values that a request check reads from outside its own function.
 *
 * `governed-surface.json` records the source of each refinement, transform, and normalization. A
 * function can read a value that it does not declare, such as `utf8` in
 * `value => utf8.encode(value).length <= 512`. A change of that value changes what the check
 * accepts, but not the source of the function. So this module finds each such value in the source
 * of the dashboard server, with the TypeScript type checker, and records its declaration.
 *
 * The router reaches the generator compiled, so a function at run time has no link to its source.
 * This module finds the source by its tokens: it compiles each function of the server source to
 * JavaScript and writes the canonical tokens that `custom-validation.ts` writes for the function at
 * run time. If a function at run time reads a name that it does not declare and no source function
 * has its tokens, the generator stops, because it cannot record the value.
 */

/** The values that the functions of one procedure read, by the name that each function uses. */
export type OutsideValues = Record<string, string>;

/** One function of the server source and the values it reads, or why the reader cannot read them. */
type SourceFunction = { readonly values: ReadonlyMap<string, string> } | { readonly limit: string };

/**
 * Every function of the server source, by its canonical tokens. The index reads the values of a
 * function only when a check looks the function up, because a check reads few of them.
 */
export interface OutsideValueIndex {
  lookup(key: string): readonly SourceFunction[];
}

/**
 * The rest of a message that a value the reader cannot read stops the generator with. It says what
 * the reader cannot read, that the stop is a limit of the reader, and where to read next.
 */
function readerLimit(construct: string): string {
  return (
    `${construct}. This is a limit of the snapshot reader, not a judged break of dashboard/v1. ` +
    'See "Known limits" in api/README.md: declare the value as a const of a module in the ' +
    "dashboard server source."
  );
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The repository: a value that a file of it declares is a fact of this repository. */
const repositoryRoot = join(packageRoot, "..", "..");

/** Whether a file belongs to the dashboard server source that this module reads. */
function isServerSource(file: ts.SourceFile, root: string): boolean {
  if (file.isDeclarationFile) return false;
  const path = relative(root, file.fileName);
  return !path.startsWith("..") && !path.split(sep).includes("node_modules");
}

/** The canonical tokens of a TypeScript text, after the compiler removes its types. */
function compiledTokens(text: string): string {
  const output = ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: false,
  }).outputText;
  return canonicalSource(output);
}

/** Whether an identifier reads a value, not a property name, a declared name, or a type. */
function readsValue(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent)) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isPropertySignature(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
  return true;
}

/** Each identifier inside a node that reads a value, without the identifiers inside a type. */
function valueIdentifiers(node: ts.Node): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (child: ts.Node): void => {
    if (ts.isTypeNode(child) || ts.isTypeParameterDeclaration(child)) return;
    if (ts.isIdentifier(child)) {
      if (readsValue(child)) found.push(child);
      return;
    }
    ts.forEachChild(child, visit);
  };
  // The node itself can be the identifier, such as `BASE` in `const LIMIT = BASE`.
  visit(node);
  return found;
}

function inside(node: ts.Node, container: ts.Node): boolean {
  return (
    node.getSourceFile() === container.getSourceFile() &&
    node.pos >= container.pos &&
    node.end <= container.end
  );
}

/**
 * Whether a file of the repository declares a value, so that its value is a fact of this
 * repository. A declaration file of the repository counts too, and the reader stops on it, because
 * it holds no value.
 */
function ownedDeclaration(declaration: ts.Declaration, program: ts.Program, root: string): boolean {
  const file = declaration.getSourceFile();
  if (program.isSourceFileDefaultLibrary(file)) return false;
  const path = relative(root, file.fileName);
  return !path.startsWith("..") && !path.split(sep).includes("node_modules");
}

/**
 * Whether an expression is the target of a write: an assignment, also inside a destructuring
 * pattern, a `for … of` or `for … in` target, a `delete`, or `++` and `--`.
 */
function isWriteTarget(expression: ts.Node): boolean {
  let current: ts.Node = expression;
  // Parentheses do not change the target, such as in `delete (LIMITS.max)`.
  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const parentOf = current.parent;
  if (ts.isDeleteExpression(parentOf)) return true;
  if (ts.isPrefixUnaryExpression(parentOf) || ts.isPostfixUnaryExpression(parentOf)) {
    return (
      parentOf.operator === ts.SyntaxKind.PlusPlusToken ||
      parentOf.operator === ts.SyntaxKind.MinusMinusToken
    );
  }
  while (
    ts.isParenthesizedExpression(current.parent) ||
    (ts.isPropertyAssignment(current.parent) && current.parent.initializer === current) ||
    ts.isShorthandPropertyAssignment(current.parent) ||
    ts.isArrayLiteralExpression(current.parent) ||
    ts.isObjectLiteralExpression(current.parent) ||
    ts.isSpreadElement(current.parent) ||
    ts.isSpreadAssignment(current.parent)
  ) {
    current = current.parent;
  }
  const parent = current.parent;
  if (
    ts.isBinaryExpression(parent) &&
    parent.left === current &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true;
  }
  return (
    (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === current
  );
}

/** Whether each value of a type is a primitive, which no code can change in place. */
function isPrimitive(type: ts.Type): boolean {
  const flags =
    ts.TypeFlags.StringLike |
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.EnumLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.Null |
    ts.TypeFlags.Undefined |
    ts.TypeFlags.Void;
  if (type.isUnion()) return type.types.every(isPrimitive);
  return (type.flags & flags) !== 0;
}

/**
 * Why the source can change the value of a recorded declaration after the declaration, or
 * undefined. The reader reads each reference to the declaration in the repository. A reference
 * must read a field, or call or construct the value. A write to a field, also in a destructuring
 * pattern, changes the value. A reference of another kind, such as a new name or an argument,
 * can give the value to code that changes it, unless the value is a primitive.
 */
function changedElsewhere(
  symbol: ts.Symbol,
  declaration: ts.Declaration,
  program: ts.Program,
  checker: ts.TypeChecker,
  root: string,
): string | undefined {
  const name = symbol.getName();
  const primitive = isPrimitive(checker.getTypeOfSymbol(symbol));
  for (const file of program.getSourceFiles()) {
    if (!isServerSource(file, root)) continue;
    // A file can name the value by its own name, by the local name of an import, such as `L` in
    // `import { LIMITS as L }`, or as a field of a namespace import, such as `limits.LIMITS`.
    const names = new Set([name]);
    for (const statement of file.statements) {
      const bindings = ts.isImportDeclaration(statement)
        ? statement.importClause?.namedBindings
        : undefined;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) names.add(element.name.text);
      }
      // A default import, such as `L` in `import L from "./limits.js"`.
      const defaultName = ts.isImportDeclaration(statement)
        ? statement.importClause?.name
        : undefined;
      if (defaultName !== undefined) names.add(defaultName.text);
    }
    let reason: string | undefined;
    const visit = (node: ts.Node): void => {
      // An import or an export names the value, such as `export default LIMITS`, but the audit
      // reads each file that uses the name.
      if (
        reason !== undefined ||
        ts.isTypeNode(node) ||
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        (ts.isExportAssignment(node) && ts.isIdentifier(node.expression))
      ) {
        return;
      }
      // A field of a namespace import names the value too, as `limits.LIMITS` or
      // `limits["LIMITS"]`.
      const field =
        (ts.isIdentifier(node) &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node) ||
        (ts.isStringLiteralLike(node) &&
          ts.isElementAccessExpression(node.parent) &&
          node.parent.argumentExpression === node);
      const named = (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && names.has(node.text);
      if (named && ((ts.isIdentifier(node) && readsValue(node)) || field)) {
        let target = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
        if (target !== undefined && (target.flags & ts.SymbolFlags.Alias) !== 0) {
          target = checker.getAliasedSymbol(target);
        }
        const reference: ts.Node = field ? node.parent : node;
        if (target === symbol && !inside(node, declaration)) {
          let outer: ts.Node = reference;
          while (
            ((ts.isPropertyAccessExpression(outer.parent) ||
              ts.isElementAccessExpression(outer.parent)) &&
              outer.parent.expression === outer) ||
            ts.isNonNullExpression(outer.parent)
          ) {
            outer = outer.parent;
          }
          const parent = outer.parent;
          const called =
            (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
            parent.expression === outer;
          if (isWriteTarget(outer)) reason = "writes a part of it";
          else if (!called && outer === reference && !primitive) {
            reason = "gives it a new name or place";
          } else if (
            !called &&
            outer !== reference &&
            !isPrimitive(checker.getTypeAtLocation(outer))
          ) {
            // A part that is an object, such as `LIMITS.nested`, can change through a new name.
            reason = "gives a part of it a new name or place";
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    if (reason !== undefined) {
      return `A request check reads ${name}, and the source ${reason} after its declaration`;
    }
  }
  return undefined;
}

/** The text that records one declaration: the value of a `const`, or the whole declaration. */
function declarationValue(declaration: ts.Declaration, name: string): string | { limit: string } {
  if (ts.isVariableDeclaration(declaration)) {
    const list = declaration.parent;
    const constant = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
    if (!constant || !ts.isIdentifier(declaration.name) || declaration.initializer === undefined) {
      return {
        limit: `A request check reads ${name}, which is not a const with a value of its own`,
      };
    }
    return compiledTokens(`const ${name} = ${declaration.initializer.getText()};`);
  }
  if (
    ts.isFunctionDeclaration(declaration) ||
    ts.isClassDeclaration(declaration) ||
    ts.isEnumDeclaration(declaration)
  ) {
    return compiledTokens(declaration.getText());
  }
  return {
    limit: `A request check reads ${name}, which a ${ts.SyntaxKind[declaration.kind]} declares`,
  };
}

/** The node whose free names a recorded declaration reads in turn. */
function valueNode(declaration: ts.Declaration): ts.Node {
  return ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined
    ? declaration.initializer
    : declaration;
}

/**
 * The values that a node reads from outside itself, and the values that those values read, by
 * name. A name that a dependency or the JavaScript runtime declares has no value here, because the
 * dependency range governs it.
 */
function readValues(
  node: ts.Node,
  checker: ts.TypeChecker,
  program: ts.Program,
  root: string,
  changes: Map<ts.Symbol, string | undefined>,
): SourceFunction {
  const values = new Map<string, string>();
  const pending: ts.Node[] = [node];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    for (const identifier of valueIdentifiers(current)) {
      let symbol = ts.isShorthandPropertyAssignment(identifier.parent)
        ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
        : checker.getSymbolAtLocation(identifier);
      if (symbol === undefined) continue;
      if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
      const declarations = symbol.declarations ?? [];
      if (declarations.length === 0) continue;
      if (declarations.some((declaration) => inside(declaration, current))) continue;
      const owned = declarations.filter((declaration) =>
        ownedDeclaration(declaration, program, root),
      );
      if (owned.length === 0) continue;
      const name = symbol.getName();
      const [declaration] = owned;
      if (owned.length > 1 || declaration === undefined) {
        return { limit: `A request check reads ${name}, which several declarations declare` };
      }
      // The record keys a value by the name that the source reads it with, so a new import behind
      // an unchanged name, such as `import { SMALL as SOURCE }`, is a changed value.
      const local = identifier.text;
      const visited = `${local}\u0000${declaration.pos}\u0000${declaration.getSourceFile().fileName}`;
      if (seen.has(visited)) continue;
      seen.add(visited);
      if (!changes.has(symbol)) {
        changes.set(symbol, changedElsewhere(symbol, declaration, program, checker, root));
      }
      const changed = changes.get(symbol);
      if (changed !== undefined) return { limit: changed };
      const value = declarationValue(declaration, name);
      if (typeof value !== "string") return value;
      const known = values.get(local);
      if (known !== undefined && known !== value) {
        return { limit: `A request check reads two values with the name ${local}` };
      }
      values.set(local, value);
      pending.push(valueNode(declaration));
    }
  }
  return { values };
}

/**
 * The texts of one source function that a compiler can give at run time. A function declaration
 * loses its `export` and `default`. An ES module keeps the local name of an import, such as `MAX`
 * in `import { LIMIT as MAX }`. A CommonJS module reads the imported name, which `runtimeText`
 * writes as `LIMIT`. So a function that reads a renamed import has a second text with the
 * imported names.
 */
function functionTexts(
  node: ts.FunctionLikeDeclaration,
  file: ts.SourceFile,
  checker: ts.TypeChecker,
): string[] {
  // A function declaration starts after its last `export` or `default`, which a compiler drops.
  let start = node.getStart(file);
  if (ts.isFunctionDeclaration(node)) {
    for (const modifier of node.modifiers ?? []) {
      const dropped =
        modifier.kind === ts.SyntaxKind.ExportKeyword ||
        modifier.kind === ts.SyntaxKind.DefaultKeyword;
      if (dropped) start = Math.max(start, modifier.end);
    }
  }
  const text = file.text.slice(start, node.end).trimEnd();
  const renames: { start: number; end: number; name: string }[] = [];
  for (const identifier of valueIdentifiers(node)) {
    const symbol = checker.getSymbolAtLocation(identifier);
    const specifier = symbol?.declarations?.find(ts.isImportSpecifier);
    if (specifier?.propertyName === undefined) continue;
    renames.push({
      start: identifier.getStart(file) - start,
      end: identifier.end - start,
      name: specifier.propertyName.text,
    });
  }
  if (renames.length === 0) return [text];
  let renamed = text;
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
  const fromLast = [...renames].sort((left, right) => right.start - left.start);
  for (const { start: from, end: to, name } of fromLast) {
    renamed = `${renamed.slice(0, from)}${name}${renamed.slice(to)}`;
  }
  return [text, renamed];
}

/**
 * Each parsed source file, by its path, with the text that it parsed. Each program of the generator
 * and of its tests reads the same library and server files, so a new program reuses a parse whose
 * text did not change. The binder binds a file once, and a later program reuses that binding, as
 * the language service does.
 */
const parsedFiles = new Map<string, { readonly text: string; readonly file: ts.SourceFile }>();

/** A compiler host that reuses each parse in `parsedFiles` while the text of the file is the same. */
function cachingHost(options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  const parse = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const text = host.readFile(fileName);
    const known = parsedFiles.get(fileName);
    if (text !== undefined && known?.text === text) return known.file;
    const file = parse(fileName, languageVersion, onError, shouldCreate);
    if (file !== undefined && text !== undefined) parsedFiles.set(fileName, { text, file });
    return file;
  };
  return host;
}

/**
 * Each TypeScript source file of the server: the files under `src` of the package, or under the
 * package itself when it has no `src`. A test file is left out, because a host does not run it.
 */
function serverSources(root: string): string[] {
  const base = existsSync(join(root, "src")) ? join(root, "src") : root;
  return readdirSync(base, { recursive: true, encoding: "utf8" })
    .filter(
      (name) =>
        /\.tsx?$/.test(name) &&
        !name.endsWith(".d.ts") &&
        !/\.test\.tsx?$/.test(name) &&
        !name.split(sep).includes("node_modules"),
    )
    .map((name) => join(base, name));
}

/**
 * Read each function of the dashboard server source and the values that it reads.
 *
 * `entry` is a module of the server, such as `src/server/router.ts`. The program follows its
 * imports. Only the functions of files under `root`, outside `node_modules`, are read.
 */
export function readOutsideValueIndex(
  entry: string = join(packageRoot, "src/server/router.ts"),
  root: string = packageRoot,
  host?: ts.CompilerHost,
  owner: string = repositoryRoot,
): OutsideValueIndex {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    customConditions: ["workhorse-source"],
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    jsx: ts.JsxEmit.ReactJSX,
  };
  // Each source file of the server is a root, so the audit of writes also reads a module that the
  // router does not import, such as the module that starts the host.
  const program = ts.createProgram({
    rootNames: [entry, ...serverSources(root)],
    options,
    host: host ?? cachingHost(options),
  });
  const checker = program.getTypeChecker();
  const functions = new Map<string, ts.FunctionLikeDeclaration[]>();
  const changes = new Map<ts.Symbol, string | undefined>();
  const read = new Map<ts.Node, SourceFunction>();
  for (const file of program.getSourceFiles()) {
    if (!isServerSource(file, root)) continue;
    const visit = (node: ts.Node): void => {
      if (
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node) ||
        (ts.isFunctionDeclaration(node) && node.body !== undefined)
      ) {
        for (const text of functionTexts(node, file, checker)) {
          const key = compiledTokens(`(${text});`);
          const list = functions.get(key) ?? [];
          list.push(node);
          functions.set(key, list);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return {
    lookup(key: string): SourceFunction[] {
      return (functions.get(key) ?? []).map((node) => {
        const known = read.get(node) ?? readValues(node, checker, program, owner, changes);
        read.set(node, known);
        return known;
      });
    },
  };
}

/**
 * The text of a function at run time, as its source writes it. A compiler that writes a module as
 * CommonJS reads an imported `LIMIT` as `import_limits.LIMIT`, and calls an imported `check` as
 * `(0, import_limits.check)(…)`. The reader writes each of these as the imported name again.
 */
function runtimeText(fn: unknown): string {
  return String(fn)
    .replaceAll(/\(\s*0\s*,\s*import_[\w$]+\.([\w$]+)\s*\)/g, "$1")
    .replaceAll(/\bimport_[\w$]+\.([\w$]+)/g, "$1");
}

/** The canonical tokens of a function at run time, as the index of the source writes them. */
function runtimeKey(fn: unknown): string {
  return canonicalSource(`(${runtimeText(fn)});`);
}

/** Each name that a function at run time reads and does not declare, from its tokens alone. */
function freeNames(fn: unknown): string[] {
  const file = ts.createSourceFile(
    "check.ts",
    `(${runtimeText(fn)});`,
    ts.ScriptTarget.Latest,
    true,
  );
  const declared = new Set<string>();
  const declare = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) declared.add(name.text);
    else
      for (const element of name.elements)
        if (!ts.isOmittedExpression(element)) declare(element.name);
  };
  const collectDeclared = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
      node.name !== undefined
    ) {
      declare(node.name);
    }
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node)) &&
      node.name !== undefined
    ) {
      declared.add(node.name.text);
    }
    ts.forEachChild(node, collectDeclared);
  };
  collectDeclared(file);
  const free = new Set<string>();
  for (const identifier of valueIdentifiers(file)) {
    const name = identifier.text;
    if (declared.has(name) || name === "undefined" || name === "arguments") continue;
    if (name in globalThis) continue;
    free.add(name);
  }
  return [...free];
}

/**
 * The values that the functions of one procedure read from outside themselves, by name.
 *
 * The reader finds the source of each function by its tokens, and the type checker resolves each
 * name there. A function that has no source and reads no outside name needs no source, such as the
 * `trim` that Zod declares.
 */
export function outsideValues(
  functions: readonly unknown[],
  index: OutsideValueIndex,
): OutsideValues {
  const values = new Map<string, string>();
  for (const fn of functions) {
    const candidates = index.lookup(runtimeKey(fn));
    // Only a function without a source uses the list of globals, because a source can declare a
    // name that the runtime also declares, such as `URL`.
    const free = candidates.length > 0 ? [] : freeNames(fn);
    if (candidates.length === 0 && free.length === 0) continue;
    const readable = candidates.filter(
      (candidate): candidate is { readonly values: ReadonlyMap<string, string> } =>
        "values" in candidate,
    );
    const limit = candidates.find((candidate) => "limit" in candidate);
    if (limit !== undefined && "limit" in limit) throw new Error(readerLimit(limit.limit));
    const [found] = readable;
    if (found === undefined) {
      throw new Error(
        readerLimit(
          `A request check reads ${free.join(", ")} from outside its function, and the reader ` +
            `finds no function of the server source with the tokens ${runtimeKey(fn)}`,
        ),
      );
    }
    const distinct = new Set(readable.map((candidate) => JSON.stringify([...candidate.values])));
    if (distinct.size > 1) {
      throw new Error(
        readerLimit(
          `Several functions of the server source have the tokens ${runtimeKey(fn)} and read different values`,
        ),
      );
    }
    for (const [name, value] of found.values) {
      const known = values.get(name);
      if (known !== undefined && known !== value) {
        throw new Error(
          readerLimit(`The request checks of one procedure read two values with the name ${name}`),
        );
      }
      values.set(name, value);
    }
  }
  const entries = [...values];
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
  entries.sort(([left], [right]) => (left < right ? -1 : 1));
  return Object.fromEntries(entries);
}
