/**
 * @fileoverview Where packages come from. A `source` is resolved once into its lock form (a URL, or a file path
 * relative to the root project) and every later load goes through that form.
 */

import { readPackage, type ArchiveLimits, type Package } from "./archive.js";
import { PackageError } from "./errors.js";
import type { PkgIO } from "./io.js";
import type { Lockfile } from "./lockfile.js";
import { LIBS_DIR, MANIFEST_FILE, parseManifest, requireLibrary } from "./manifest.js";
import { dirname, join, relative } from "./paths.js";
import { treeHash } from "./treeHash.js";

/** What a dependency's relative `source` or `path` is relative to: the folder or package that declared it. */
export type Origin =
    | { kind: "dir"; dir: string }
    | { kind: "url"; url: string }
    /** Relative to the root project. */
    | { kind: "file"; file: string };

/** Loads the package at a lock-form source. `name` is what the requirer expects to get. */
export type PackageLoader = (name: string, source: string) => Promise<Package>;

export const isUrl = (source: string): boolean => /^https:\/\//.test(source);

/** The lock form of `source` as written by a manifest at `origin`. */
export function resolveSource(source: string, origin: Origin, rootDir: string): string {
    if (isUrl(source)) return source;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) throw new PackageError("fetch-failed", `'${source}' isn't an https:// URL; packages are only downloaded over https`);
    switch (origin.kind) {
        case "url": {
            const url = new URL(source, origin.url).href;
            if (!isUrl(url)) throw new PackageError("fetch-failed", `'${source}' in a package from ${origin.url} doesn't resolve to an https:// URL`);
            return url;
        }
        case "dir":
            return relative(rootDir, join(origin.dir, source));
        case "file":
            return relative(rootDir, join(rootDir, dirname(origin.file), source));
    }
}

/** The origin for whatever a package loaded from `source` declares. */
export function originOf(source: string): Origin {
    if (isUrl(source)) return { kind: "url", url: source };
    return { kind: "file", file: source };
}

/** Fetches URLs and reads files, every time. */
export function networkLoader(io: PkgIO, rootDir: string, limits?: ArchiveLimits): PackageLoader {
    return async (_name, source) => {
        let bytes: Uint8Array | null;
        try {
            bytes = isUrl(source) ? await io.fetch(source) : await io.readFile(join(rootDir, source));
        } catch (err) {
            throw new PackageError("fetch-failed", `couldn't download ${source}: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!bytes) throw new PackageError("fetch-failed", `couldn't find '${source}'`);
        return readPackage(bytes, source, limits);
    };
}

/**
 * Reuses what's already in `libs/` when the lock says it came from the same source and its hash still matches,
 * so adding or removing one library doesn't re-download (or silently upgrade) the rest.
 * @param fallback - Used on a miss; null makes a miss an error, for commands that never touch the network.
 */
export function cachedLoader(io: PkgIO, rootDir: string, lock: Lockfile | null, fallback: PackageLoader | null): PackageLoader {
    return async (name, source) => {
        const locked = lock?.libs.find((lib) => lib.name === name && lib.source === source);
        if (locked?.hash) {
            const files = await io.readTree(join(rootDir, LIBS_DIR, name));
            const manifestBytes = files.get(MANIFEST_FILE);
            if (manifestBytes && (await treeHash(files)) === locked.hash) {
                const where = `${LIBS_DIR}/${name}/${MANIFEST_FILE}`;
                return { manifest: requireLibrary(parseManifest(new TextDecoder().decode(manifestBytes), where), where), files };
            }
        }
        if (fallback) return fallback(name, source);
        throw new PackageError("missing-lib", `${LIBS_DIR}/${name} is missing or changed. Run 'katnip install' to restore it`);
    };
}
