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

/**
 * Turns an import specifier into a module's identity and contents.
 * @param specifier - The literal text between the quotes, e.g. "./thing.knip".
 * @param fromPath - Identity of the importing file, as previously returned by this resolver.
 * @returns The resolved module, or null if it does not exist.
 */
export type ImportResolver = (
    specifier: string,
    fromPath: string,
) => { path: string; source: string } | null;

/** Same contract for costume and sound files: bytes, or null if the file does not exist. */
export type AssetReader = (specifier: string, fromPath: string) => Uint8Array | null;

/** Single `import` declaration after target file is fully parsed. */
export interface ImportedModule {
    namespace: string;
    /** `import "./x.knip" as *`: the file's public names join the importer's scope, and its sprites join the build. */
    glob: boolean;
    ast: AST;
    reporter: ErrorReporter;
    sourcePath: string;
    importNode: ImportDeclarationNode;
    imports: ImportedModule[];
}

/** Stripped down version of import module. */
type ParsedModule = Pick<ImportedModule, "ast" | "reporter" | "imports">;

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

    const walk = (ast: AST, fromPath: string, reporter: ErrorReporter): ImportedModule[] => {
        const modules: ImportedModule[] = [];

        for (const stmt of ast.body) {
            if (stmt.type !== "ImportDeclaration") continue;

            const target = resolve(stmt.specifier, fromPath);
            if (!target) {
                reporter.add(
                    new KatnipError("Import", `Cannot resolve module '${stmt.specifier}'`, specifierSpan(stmt)),
                );
                continue;
            }
            if (inFlight.has(target.path)) {
                reporter.add(
                    new KatnipError("Import", `Circular import cycle through '${stmt.specifier}'`, specifierSpan(stmt)),
                );
                continue;
            }

            let module = parsed.get(target.path);
            if (!module) {
                const moduleReporter = new ErrorReporter(target.source, true);
                const tokens = new Lexer(moduleReporter, logger).tokenize(target.source);
                const moduleAst = new Parser(moduleReporter, logger).parse(tokens) ?? { body: [] };

                inFlight.add(target.path);
                module = { ast: moduleAst, reporter: moduleReporter, imports: walk(moduleAst, target.path, moduleReporter) };
                inFlight.delete(target.path);
                parsed.set(target.path, module);
            }

            const glob = stmt.alias === "*";
            modules.push({
                ...module,
                glob,
                // A glob import still names the file, to keep its private variables apart from other files' on the stage
                namespace: (!glob && stmt.alias) || defaultNamespace(target.path),
                sourcePath: target.path,
                importNode: stmt,
            });
        }

        return modules;
    };

    return walk(ast, fromPath, reporter);
}
