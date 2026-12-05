import { readFileSync } from "node:fs";
import path from "node:path";

import { packageResolver, type ReadTextSync } from "../packages/index.js";
import type { AssetReader, ImportResolver } from "../semantic/ModuleLoader.js";

/** A file's unsaved text, as an editor holds it, or undefined to read it from disk. */
export type OpenFiles = (path: string) => string | undefined;

/** Resolves file imports (`./thing`, `./thing.knip`) relative to the importing file. */
export function fileResolver(open?: OpenFiles): ImportResolver {
    const read = readTextSync(open);
    return (specifier, fromPath) => {
        const resolved = path.resolve(path.dirname(fromPath), specifier.endsWith(".knip") ? specifier : `${specifier}.knip`);
        const source = read(resolved);
        return source === null ? null : { path: resolved, source };
    };
}

/** Resolves file and package imports for a compile of `entryPath`. */
export function projectResolver(entryPath: string, open?: OpenFiles): ImportResolver {
    return packageResolver(entryPath, fileResolver(open), readTextSync(open));
}

export const fileAssetReader: AssetReader = (specifier, fromPath) => {
    try {
        return readFileSync(path.resolve(path.dirname(fromPath), specifier));
    } catch {
        return null;
    }
};

export function readTextSync(open?: OpenFiles): ReadTextSync {
    return (file) => {
        const resolved = path.resolve(file);
        const unsaved = open?.(resolved);
        if (unsaved !== undefined) return unsaved;
        try {
            return readFileSync(resolved, "utf8");
        } catch {
            return null;
        }
    };
}
