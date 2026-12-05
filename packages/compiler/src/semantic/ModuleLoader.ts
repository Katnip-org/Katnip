/**
 * @fileoverview Resolves `import` declarations into parsed modules.
 * All path and I/O handling lives in the host-supplied resolver, so the CLI (fs), the editor (open documents) and the web playground (virtual files) each supply their own.
 * Inspired by https://www.reddit.com/r/ProgrammingLanguages/comments/105jh40/import_mechanisms_in_custom_languages/
 */

import { Lexer } from "../lexer/Lexer.js";
import { Parser } from "../parser/Parser.js";
import { ErrorReporter, KatnipError } from "../utils/ErrorReporter.js";
import { Logger } from "../utils/Logger.js";
import type { AST, ImportDeclarationNode, SpriteDeclarationNode } from "../parser/AST-nodes.js";

/** A module an import resolved to. */
export interface ResolvedModule {
    path: string;
    source: string;
    /** The namespace an import without `as` binds. Defaults to the file's stem; a package names its own. */
    namespace?: string;
    /** Set when the module is a package's entry file: the prefix every name the package emits carries. */
    packagePrefix?: string;
}

/** The package a module belongs to. Its emitted names carry the package's prefix, never an import's `as`. */
export interface ModulePackage {
    prefix: string;
    /** The package's entry file, as opposed to a file the package imports by relative path. */
    entry: boolean;
}

/**
 * Turns an import specifier into a module's identity and contents.
 * @param specifier - The literal text between the quotes, e.g. "./thing.knip".
 * @param fromPath - Identity of the importing file, as previously returned by this resolver.
 * @returns The resolved module, `{ error }` to explain why it can't be resolved, or null if it does not exist.
 */
export type ImportResolver = (
    specifier: string,
    fromPath: string,
) => ResolvedModule | { error: string } | null;

/** Same contract for costume and sound files: bytes, or null if the file does not exist. */
export type AssetReader = (specifier: string, fromPath: string) => Uint8Array | null;

/** Single `import` declaration after target file is fully parsed. */
export interface ImportedModule {
    namespace: string;
    /** Absent for the root project's own files. */
    package?: ModulePackage;
    /** `import "./x.knip" as *`: the file's public names join the importer's scope, and its sprites join the build. */
    glob: boolean;
    ast: AST;
    reporter: ErrorReporter;
    sourcePath: string;
    importNode: ImportDeclarationNode;
    imports: ImportedModule[];
}

/** Stripped down version of import module. */
type ParsedModule = Pick<ImportedModule, "ast" | "reporter" | "imports" | "package">;

/** Underlines the quoted path (quotes included) rather than the whole statement. */
export function specifierSpan(stmt: Pick<ImportDeclarationNode, "specifierLoc">) {
    const { start, end } = stmt.specifierLoc;
    return { line: start.line, column: start.column, endLine: end.line, endColumn: end.column };
}

/**
 * An imported file's error, located at the import (its line numbers can't be shown against the importer)
 * and naming its own place as `path:line:col: message`, like the IR's.
 */
export function importedError(module: ImportedModule, err: KatnipError): KatnipError {
    const at = err.location ? `:${err.location.line}:${err.location.column}` : "";
    return new KatnipError(err.source, `${module.sourcePath}${at}: ${err.message}`, specifierSpan(module.importNode), err.severity, false);
}

/** The sprites (and `stage {}`) a file declares, which join the build when it is imported `as *`. */
export const spritesOf = (ast: AST) => ast.body.filter((s): s is SpriteDeclarationNode => s.type === "SpriteDeclaration");

function defaultNamespace(path: string): string {
    return path.split(/[\\/]/).pop()!.replace(/\.knip$/, "");
}

/**
 * Walks the import graph starting from a parsed file. Each file is read and parsed once;
 * unresolvable specifiers and import cycles are reported against the importing file and skipped.
 * @param ast - The importing file's AST.
 * @param fromPath - The importing file's identity.
 * @param reporter - The importing file's reporter, for resolution errors.
 */
export function loadImports(
    ast: AST,
    fromPath: string,
    resolve: ImportResolver,
    reporter: ErrorReporter,
    logger: Logger = new Logger(),
): ImportedModule[] {
    const parsed = new Map<string, ParsedModule>();
    const inFlight = new Set<string>([fromPath]); // the entry file counts, so `a` importing it back is a cycle

    /** @param owner - The package the importing file belongs to; files it reaches by path belong to it too. */
    const walk = (ast: AST, fromPath: string, reporter: ErrorReporter, owner?: ModulePackage): ImportedModule[] => {
        const modules: ImportedModule[] = [];

        for (const stmt of ast.body) {
            if (stmt.type !== "ImportDeclaration") continue;

            const target = resolve(stmt.specifier, fromPath);
            if (!target || "error" in target) {
                const message = target?.error ?? `Cannot resolve module '${stmt.specifier}'`;
                reporter.add(new KatnipError("Import", message, specifierSpan(stmt)));
                continue;
            }
            if (inFlight.has(target.path)) {
                reporter.add(
                    new KatnipError("Import", `Circular import cycle through '${stmt.specifier}'`, specifierSpan(stmt)),
                );
                continue;
            }

            let pkg: ModulePackage | undefined;
            if (target.packagePrefix !== undefined) pkg = { prefix: target.packagePrefix, entry: true };
            else if (owner) pkg = { prefix: owner.prefix, entry: false };

            let module = parsed.get(target.path);
            // A file is parsed once, so it can only have one set of emitted names
            if (module && !samePackage(module.package, pkg)) {
                reporter.add(new KatnipError("Import", `'${stmt.specifier}' is already imported as ${describePackage(module.package)}; import it the same way everywhere`, specifierSpan(stmt)));
                continue;
            }
            if (!module) {
                const moduleReporter = new ErrorReporter(target.source, true);
                const tokens = new Lexer(moduleReporter, logger).tokenize(target.source);
                const moduleAst = new Parser(moduleReporter, logger).parse(tokens) ?? { body: [] };

                inFlight.add(target.path);
                module = { ast: moduleAst, reporter: moduleReporter, package: pkg, imports: walk(moduleAst, target.path, moduleReporter, pkg) };
                inFlight.delete(target.path);
                parsed.set(target.path, module);
            }

            const glob = stmt.alias === "*";
            modules.push({
                ...module,
                glob,
                // A glob import still names the file, to keep its private variables apart from other files' on the stage
                namespace: (!glob && stmt.alias) || target.namespace || defaultNamespace(target.path),
                sourcePath: target.path,
                importNode: stmt,
            });
        }

        return modules;
    };

    return walk(ast, fromPath, reporter);
}

const samePackage = (a: ModulePackage | undefined, b: ModulePackage | undefined): boolean =>
    a?.prefix === b?.prefix && a?.entry === b?.entry;

function describePackage(pkg: ModulePackage | undefined): string {
    if (!pkg) return "a project file";
    if (pkg.entry) return `the package '${pkg.prefix}'`;
    return `a file inside the package '${pkg.prefix}'`;
}
