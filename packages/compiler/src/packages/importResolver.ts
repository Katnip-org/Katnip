/**
 * @fileoverview Resolves package imports (`import "vector-math"`) during a compile. A specifier that doesn't start
 * with `./`, `../` or `/` names a package; everything else goes to the host's file resolver unchanged.
 * Compiles are synchronous, so this reads manifests and the lock through a synchronous `readText`.
 */

import type { ImportResolver } from "../semantic/ModuleLoader.js";
import { PackageError } from "./errors.js";
import { isPathSource, parseLock, pathOf, type Lockfile } from "./lockfile.js";
import { emittedPrefix, isPackageName, LIBS_DIR, LOCK_FILE, MANIFEST_FILE, parseManifest, requireLibrary, type Manifest } from "./manifest.js";
import { dirname, isAbsolute, isInside, join } from "./paths.js";

/** A text file's contents, or null if it doesn't exist. */
export type ReadTextSync = (path: string) => string | null;

export const isPackageSpecifier = (specifier: string): boolean => !/^\.{1,2}[\\/]/.test(specifier) && !isAbsolute(specifier);

/**
 * Wraps a file resolver so package imports resolve too.
 * @param entryPath - The file being compiled. Its project is the root: the nearest enclosing folder with a
 *   `katnip.lock`, else the nearest with a `katnip.toml`. Only the root's lock is ever read.
 */
export function packageResolver(entryPath: string, files: ImportResolver, readText: ReadTextSync): ImportResolver {
    const projects = new ProjectCache(readText);
    /** Module path => the library folder it belongs to, for every file a package entry reaches. */
    const libDirs = new Map<string, string>();

    return (specifier, fromPath) => {
        if (!isPackageSpecifier(specifier)) return resolveFile(specifier, fromPath);
        try {
            return resolvePackage(specifier, fromPath);
        } catch (err) {
            if (!(err instanceof PackageError)) throw err;
            return { error: err.message };
        }
    };

    function resolvePackage(name: string, fromPath: string) {
        if (!isPackageName(name))
            throw new PackageError("invalid-name", `'${name}' is not a package name. For a file, write "./${name}"`);

        const ownDir = projects.nearest(dirname(fromPath));
        if (!ownDir) throw new PackageError("not-a-project", `'${name}' is a package import, but this file isn't inside a project with a ${MANIFEST_FILE}`);
        if (!projects.manifest(ownDir)!.dependencies.some((dep) => dep.name === name))
            throw new PackageError("undeclared-dependency", `'${name}' isn't listed in [dependencies] of ${join(ownDir, MANIFEST_FILE)}`);

        const root = projects.root(dirname(entryPath));
        const locked = root?.lock?.libs.find((lib) => lib.name === name);
        if (!root?.lock) throw new PackageError("missing-lock", `no ${LOCK_FILE} yet. Run 'katnip update' to install [dependencies]`);
        if (!locked) throw new PackageError("stale-lock", `'${name}' isn't in ${LOCK_FILE}. Run 'katnip update' to install it`);

        const libDir = isPathSource(locked.source) ? pathOf(root.dir, locked.source) : join(root.dir, LIBS_DIR, name);
        const manifest = projects.manifest(libDir);
        if (!manifest) throw new PackageError("missing-lib", `${libDir} is missing. Run 'katnip install' to restore it`);
        const library = requireLibrary(manifest, join(libDir, MANIFEST_FILE));

        const target = files(join(libDir, library.library.entry), fromPath);
        if (!target) throw new PackageError("missing-lib", `'${name}' has no '${library.library.entry}', the entry its manifest names`);
        if ("error" in target) return target;
        libDirs.set(target.path, libDir);
        return { ...target, namespace: library.library.namespace, packagePrefix: emittedPrefix(root.manifest, library) };
    }

    /** A package's files may only import files inside its own folder. */
    function resolveFile(specifier: string, fromPath: string) {
        const target = files(specifier, fromPath);
        const libDir = libDirs.get(fromPath);
        if (!target || "error" in target || libDir === undefined) return target;
        if (!isInside(target.path, libDir))
            return { error: `'${specifier}' is outside its package's folder (${libDir}); a package can only import its own files and other packages` };
        libDirs.set(target.path, libDir);
        return target;
    }
}

interface RootProject {
    dir: string;
    manifest: Manifest;
    lock: Lockfile | null;
}

/** The root project for a file in `dir` (see packageResolver), or null if it isn't inside a project. */
export function findProjectDir(dir: string, readText: ReadTextSync): string | null {
    return new ProjectCache(readText).root(dir)?.dir ?? null;
}

/** Manifests and the root lock, each read and parsed at most once per compile. */
class ProjectCache {
    private readonly manifests = new Map<string, Manifest | null>();
    private rootProject: RootProject | null | undefined;

    constructor(private readonly readText: ReadTextSync) {}

    manifest(dir: string): Manifest | null {
        let manifest = this.manifests.get(dir);
        if (manifest === undefined) {
            const text = this.readText(join(dir, MANIFEST_FILE));
            manifest = text === null ? null : parseManifest(text, join(dir, MANIFEST_FILE));
            this.manifests.set(dir, manifest);
        }
        return manifest;
    }

    /** The nearest folder at or above `dir` with a manifest. */
    nearest(dir: string): string | null {
        for (let at = join(dir); ; at = dirname(at)) {
            if (this.manifest(at)) return at;
            if (dirname(at) === at) return null;
        }
    }

    /**
     * Searching past the nearest manifest for a lock lets a file inside `libs/<name>/` or a path dependency's
     * folder be opened on its own and still resolve against the project that installed it.
     */
    /** @param dir - The folder of the file being compiled. */
    root(dir: string): RootProject | null {
        if (this.rootProject !== undefined) return this.rootProject;
        const nearest = this.nearest(dir);
        if (nearest === null) this.rootProject = null;
        else this.rootProject = this.lockedAbove(nearest) ?? { dir: nearest, manifest: this.manifest(nearest)!, lock: null };
        return this.rootProject;
    }

    /** The first project at or above `dir` that has a lock file. */
    private lockedAbove(dir: string): RootProject | null {
        for (let at: string | null = dir; at; at = this.parentProject(at)) {
            const text = this.readText(join(at, LOCK_FILE));
            if (text !== null) return { dir: at, manifest: this.manifest(at)!, lock: parseLock(text) };
        }
        return null;
    }

    private parentProject(dir: string): string | null {
        const parent = dirname(dir);
        return parent === dir ? null : this.nearest(parent);
    }
}
