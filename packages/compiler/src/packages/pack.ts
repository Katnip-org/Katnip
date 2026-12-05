/**
 * @fileoverview `katnip pack`: zips the current library into a `.kpkg`. The working manifest is never modified;
 * only the copy inside the package is rewritten, with path dependencies swapped for their published sources.
 */

import { readPackage, writePackage, type ArchiveLimits } from "./archive.js";
import { PackageError } from "./errors.js";
import type { PkgIO } from "./io.js";
import { LIBS_DIR, LOCK_FILE, MANIFEST_FILE, requireLibrary } from "./manifest.js";
import { setDependency } from "./manifestEdit.js";
import { isInside, join, relative } from "./paths.js";
import type { Project } from "./project.js";

const ALWAYS_EXCLUDED = new Set([LIBS_DIR, LOCK_FILE, ".git"]);
const JUNK_FILES = new Set([".DS_Store", "Thumbs.db"]);

export interface PackResult {
    /** `<name>-<version>.kpkg`, a suggestion: identity comes from the manifest, not the file name. */
    fileName: string;
    bytes: Uint8Array;
}

export async function pack(project: Project, io: PkgIO, limits?: ArchiveLimits): Promise<PackResult> {
    const manifest = requireLibrary(project.manifest);
    const { name, version } = manifest.package;

    let manifestText = project.manifestText;
    const pathDirs = new Set<string>();
    for (const dep of manifest.dependencies) {
        if (dep.path === undefined) continue;
        if (dep.source === undefined)
            throw new PackageError("no-source", `${dep.name} has no source. Publish it and add one, or import it as a local module`);
        const dir = join(project.dir, dep.path);
        if (!isInside(dir, project.dir))
            throw new PackageError("path-escape", `${dep.name}'s path '${dep.path}' is outside the project`);
        pathDirs.add(relative(project.dir, dir));
        manifestText = setDependency(manifestText, { name: dep.name, version: dep.version, source: dep.source });
    }

    const outputName = `${name}-${version}.kpkg`;
    const skip = (path: string): boolean =>
        ALWAYS_EXCLUDED.has(path) ||
        pathDirs.has(path) ||
        path === outputName ||
        JUNK_FILES.has(path.split("/").pop()!);
    const files = await io.readTree(project.dir, skip);
    files.set(MANIFEST_FILE, new TextEncoder().encode(manifestText));

    const bytes = writePackage(files);
    // What gets packed must install: run it through the same checks `katnip add` will
    readPackage(bytes, outputName, limits);
    return { fileName: outputName, bytes };
}
