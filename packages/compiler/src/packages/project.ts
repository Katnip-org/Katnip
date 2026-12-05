import { PackageError } from "./errors.js";
import { readText, type PkgIO } from "./io.js";
import { LOCK_FILE, MANIFEST_FILE, parseManifest, type Manifest } from "./manifest.js";
import { parseLock, type Lockfile } from "./lockfile.js";
import { join } from "./paths.js";

/** A folder with a `katnip.toml`, as the installer sees it. */
export interface Project {
    dir: string;
    /** Kept so edits can preserve the author's layout. */
    manifestText: string;
    manifest: Manifest;
    lock: Lockfile | null;
}

export async function loadProject(dir: string, io: PkgIO): Promise<Project> {
    const manifestText = await readText(io, join(dir, MANIFEST_FILE));
    if (manifestText === null) throw new PackageError("not-a-project", `no ${MANIFEST_FILE} in ${dir}. Create one with a [package] section first`);
    const lockText = await readText(io, join(dir, LOCK_FILE));
    return {
        dir,
        manifestText,
        manifest: parseManifest(manifestText),
        lock: lockText === null ? null : parseLock(lockText),
    };
}
