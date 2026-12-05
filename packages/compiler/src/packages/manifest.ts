/**
 * @fileoverview Reads and validates `katnip.toml`. A project is a library if and only if it has a `[library]` section.
 */

import { parse, TomlError } from "smol-toml";

import { PackageError } from "./errors.js";
import { isAbsolute, join } from "./paths.js";
import { isRange, isVersion } from "./semver.js";

export const MANIFEST_FILE = "katnip.toml";
export const LOCK_FILE = "katnip.lock";
export const LIBS_DIR = "libs";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const isPackageName = (name: string): boolean => NAME.test(name);

export interface PackageSection {
    name?: string;
    version?: string;
    description?: string;
    authors?: string[];
    license?: string;
    licenseFile?: string;
    repository?: string;
}

export interface LibrarySection {
    entry: string;
    namespace: string;
}

/** One `[dependencies]` entry. Remote has `version` + `source`, path has `path`, and path + remote has all three. */
export interface Dependency {
    name: string;
    version?: string;
    source?: string;
    path?: string;
    /** Root project only: overrides the library's emitted prefix. */
    prefix?: string;
}

export interface Manifest {
    package: PackageSection;
    library?: LibrarySection;
    dependencies: Dependency[];
}

/** A manifest that can be installed or packed: it names itself and declares `[library]`. */
export interface LibraryManifest extends Manifest {
    package: PackageSection & { name: string; version: string };
    library: LibrarySection;
}

/** @param where - Shown in errors, so a bad manifest inside a package names that package. */
export function parseManifest(text: string, where = MANIFEST_FILE): Manifest {
    const fail = (message: string): never => {
        throw new PackageError("invalid-manifest", `${where}: ${message}`);
    };

    let doc: Record<string, unknown>;
    try {
        doc = parse(text);
    } catch (err) {
        if (!(err instanceof TomlError)) throw err;
        return fail(err.message);
    }

    const pkg = table(doc, "package", fail);
    const lib = table(doc, "library", fail);
    const deps = table(doc, "dependencies", fail);

    const manifest: Manifest = {
        package: {
            name: str(pkg, "name", fail),
            version: str(pkg, "version", fail),
            description: str(pkg, "description", fail),
            authors: strings(pkg, "authors", fail),
            license: str(pkg, "license", fail),
            licenseFile: str(pkg, "license-file", fail),
            repository: str(pkg, "repository", fail),
        },
        dependencies: [],
    };

    const { name, version } = manifest.package;
    if (name !== undefined && !isPackageName(name))
        throw new PackageError("invalid-name", `${where}: '${name}' is not a valid package name; use lowercase letters, digits and '-'`);
    if (version !== undefined && !isVersion(version)) fail(`version '${version}' is not SemVer (MAJOR.MINOR.PATCH)`);

    if (doc.library !== undefined) {
        manifest.library = {
            entry: str(lib, "entry", fail) ?? fail("[library] needs an 'entry'"),
            namespace: str(lib, "namespace", fail) ?? fail("[library] needs a 'namespace'"),
        };
        checkLibrary(manifest, fail);
    }

    for (const [name, value] of Object.entries(deps)) {
        if (!isPackageName(name)) fail(`dependency '${name}' is not a valid package name`);
        if (!isTable(value)) fail(`dependency '${name}' must be a table, like { version = "^1.0.0", source = "..." }`);
        manifest.dependencies.push(checkDependency(name, value as Record<string, unknown>, fail));
    }
    return manifest;
}

/** Narrows to a library manifest. parseManifest already made `[library]` require a name and version. */
export function requireLibrary(manifest: Manifest, where = MANIFEST_FILE): LibraryManifest {
    if (!manifest.library) throw new PackageError("missing-manifest", `${where} has no [library] section, so it is a project, not a library`);
    return manifest as LibraryManifest;
}

/** What a library's top-level names are prefixed with in the .sb3: the root's `prefix` override, else its namespace. */
export const emittedPrefix = (root: Manifest, library: LibraryManifest): string =>
    root.dependencies.find((dep) => dep.name === library.package.name)?.prefix ?? library.library.namespace;

/** Turns any text (a file name, a sprite project's title) into a valid package name. */
export function toPackageName(text: string): string {
    const name = text.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
    return isPackageName(name) ? name : "project";
}

function checkLibrary(manifest: Manifest, fail: (message: string) => never): void {
    const { entry, namespace } = manifest.library!;
    if (manifest.package.name === undefined) fail("a library needs [package] name");
    if (manifest.package.version === undefined) fail("a library needs [package] version");
    if (!entry.endsWith(".knip")) fail(`[library] entry '${entry}' must be a .knip file`);
    if (isAbsolute(entry) || join(entry).split("/").includes("..")) fail(`[library] entry '${entry}' must stay inside the project`);
    if (!IDENTIFIER.test(namespace)) fail(`[library] namespace '${namespace}' is not a valid Katnip identifier`);
}

function checkDependency(name: string, value: Record<string, unknown>, fail: (message: string) => never): Dependency {
    const dep: Dependency = {
        name,
        version: str(value, "version", fail),
        source: str(value, "source", fail),
        path: str(value, "path", fail),
        prefix: str(value, "prefix", fail),
    };
    const remote = dep.version !== undefined || dep.source !== undefined;
    if (remote && (dep.version === undefined || dep.source === undefined))
        fail(`dependency '${name}' needs both 'version' and 'source'`);
    if (!remote && dep.path === undefined) fail(`dependency '${name}' needs a 'path', or a 'version' and 'source'`);
    if (dep.version !== undefined && !isRange(dep.version)) fail(`dependency '${name}' has an invalid version range '${dep.version}'`);
    if (dep.source !== undefined && /^[a-z]+:/i.test(dep.source) && !/^https:\/\//.test(dep.source) && !isAbsolute(dep.source))
        fail(`dependency '${name}' source must be an https:// URL or a file path`);
    if (dep.prefix !== undefined && !IDENTIFIER.test(dep.prefix)) fail(`dependency '${name}' prefix '${dep.prefix}' is not a valid Katnip identifier`);
    return dep;
}

const isTable = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

function table(doc: Record<string, unknown>, key: string, fail: (message: string) => never): Record<string, unknown> {
    const value = doc[key];
    if (value === undefined) return {};
    if (!isTable(value)) fail(`[${key}] must be a table`);
    return value as Record<string, unknown>;
}

function str(t: Record<string, unknown>, key: string, fail: (message: string) => never): string | undefined {
    const value = t[key];
    if (value !== undefined && typeof value !== "string") fail(`'${key}' must be a string`);
    return value as string | undefined;
}

function strings(t: Record<string, unknown>, key: string, fail: (message: string) => never): string[] | undefined {
    const value = t[key];
    if (value !== undefined && !(Array.isArray(value) && value.every((v) => typeof v === "string"))) fail(`'${key}' must be an array of strings`);
    return value as string[] | undefined;
}
