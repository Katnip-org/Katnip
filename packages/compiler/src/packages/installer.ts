/**
 * @fileoverview The package commands, shared by every host. Each one works out the complete new state in memory
 * first and only then writes `libs/`, `katnip.lock` and `katnip.toml`, so a failure changes nothing.
 */

import type { ArchiveLimits } from "./archive.js";
import { PackageError } from "./errors.js";
import { readText, writeText, type PkgIO } from "./io.js";
import { checkLockMatches, isPathSource, stringifyLock, type Lockfile } from "./lockfile.js";
import { LIBS_DIR, LOCK_FILE, MANIFEST_FILE, parseManifest, requireLibrary, type Dependency } from "./manifest.js";
import { removeDependency, setDependency } from "./manifestEdit.js";
import { join } from "./paths.js";
import type { Project } from "./project.js";
import { resolveDependencies, toLockfile, type Resolution } from "./resolve.js";
import { compareVersions, parseVersion } from "./semver.js";
import { cachedLoader, networkLoader, resolveSource, type PackageLoader } from "./sources.js";
import { treeHash } from "./treeHash.js";

export interface InstallOptions {
    limits?: ArchiveLimits;
}

export interface AddOptions extends InstallOptions {
    /** Asked before an existing dependency is replaced; resolving false cancels the add. Without it, replacing proceeds. */
    confirm?: (question: string) => Promise<boolean>;
}

/** A remote `.kpkg` (an https:// URL or a path relative to the project) or a library folder relative to the project. */
export type AddTarget = { source: string } | { path: string };

export type AddResult = { added: Dependency; lock: Lockfile } | { cancelled: true };

export async function add(project: Project, io: PkgIO, target: AddTarget, options: AddOptions = {}): Promise<AddResult> {
    const network = networkLoader(io, project.dir, options.limits);
    let dep: Dependency;
    let version: string;
    let seeded: PackageLoader = network;

    if ("source" in target) {
        const source = resolveSource(target.source, { kind: "dir", dir: project.dir }, project.dir);
        const pkg = await network("", source);
        ({ version } = pkg.manifest.package);
        dep = { name: pkg.manifest.package.name, version: `^${version}`, source };
        // Resolution asks for this source again; hand back the copy already downloaded
        seeded = async (name, wanted) => {
            if (wanted === source) return pkg;
            return network(name, wanted);
        };
    } else {
        const text = await readText(io, join(project.dir, target.path, MANIFEST_FILE));
        if (text === null) throw new PackageError("missing-manifest", `no ${MANIFEST_FILE} in ${target.path}`);
        const where = `${target.path}/${MANIFEST_FILE}`;
        const manifest = requireLibrary(parseManifest(text, where), where);
        ({ version } = manifest.package);
        dep = { name: manifest.package.name, path: join(target.path) };
    }

    const existing = project.manifest.dependencies.find((d) => d.name === dep.name);
    if (existing) {
        dep.prefix = existing.prefix;
        const installed = project.lock?.libs.find((lib) => lib.name === dep.name)?.version;
        if (options.confirm && !(await options.confirm(replaceQuestion(dep.name, installed, version)))) return { cancelled: true };
    }

    const manifestText = setDependency(project.manifestText, dep);
    const lock = await apply(project, io, manifestText, cachedLoader(io, project.dir, project.lock, seeded));
    await ignoreLibs(project.dir, io);
    return { added: dep, lock };
}

/** Rebuilds `libs/` exactly from `katnip.lock`, for a fresh clone or after a failed hash check. Never re-resolves. */
export async function install(project: Project, io: PkgIO, options: InstallOptions = {}): Promise<Lockfile> {
    const lock = requireLock(project);
    const network = networkLoader(io, project.dir, options.limits);
    const remote = lock.libs.filter((lib) => !isPathSource(lib.source));

    for (const lib of remote) {
        const dir = join(project.dir, LIBS_DIR, lib.name);
        if ((await treeHash(await io.readTree(dir))) === lib.hash) continue;

        const pkg = await network(lib.name, lib.source);
        const { name, version } = pkg.manifest.package;
        if (name !== lib.name || version !== lib.version || (await treeHash(pkg.files)) !== lib.hash)
            throw new PackageError(
                "hash-mismatch",
                `${lib.source} no longer has the '${lib.name} ${lib.version}' that katnip.lock recorded. Run 'katnip update ${lib.name}' to accept what it has now`,
            );
        await io.writeTree(dir, pkg.files);
    }
    await removeStaleLibs(project.dir, io, new Set(remote.map((lib) => lib.name)));
    return lock;
}

/** Drops a dependency and prunes whatever only it needed. Works from `libs/` alone, without the network. */
export async function remove(project: Project, io: PkgIO, name: string): Promise<Lockfile> {
    if (!project.manifest.dependencies.some((dep) => dep.name === name))
        throw new PackageError("not-a-dependency", `'${name}' isn't in [dependencies]`);
    return apply(project, io, removeDependency(project.manifestText, name), cachedLoader(io, project.dir, project.lock, null));
}

/** Re-fetches sources (all of them, or only `name`'s) and re-resolves within the declared ranges. */
export async function update(project: Project, io: PkgIO, name?: string, options: InstallOptions = {}): Promise<Lockfile> {
    const network = networkLoader(io, project.dir, options.limits);
    if (name === undefined) return apply(project, io, project.manifestText, network);
    if (!project.lock?.libs.some((lib) => lib.name === name) && !project.manifest.dependencies.some((dep) => dep.name === name))
        throw new PackageError("not-a-dependency", `'${name}' isn't a dependency of this project`);
    const cached = cachedLoader(io, project.dir, project.lock, network);
    return apply(project, io, project.manifestText, async (wanted, source) => {
        if (wanted === name) return network(wanted, source);
        return cached(wanted, source);
    });
}

/** What `build` checks before compiling: the lock is current, and every remote library is present and untouched. */
export async function verify(project: Project, io: PkgIO): Promise<void> {
    if (!project.lock && !project.manifest.dependencies.length) return;
    const lock = requireLock(project);
    checkLockMatches(project.manifest, lock, project.dir);

    for (const lib of lock.libs) {
        if (isPathSource(lib.source)) continue;
        const files = await io.readTree(join(project.dir, LIBS_DIR, lib.name));
        if (!files.size) throw new PackageError("missing-lib", `${LIBS_DIR}/${lib.name} is missing. Run 'katnip install' to restore it`);
        if ((await treeHash(files)) !== lib.hash)
            throw new PackageError(
                "hash-mismatch",
                `${LIBS_DIR}/${lib.name} does not match katnip.lock. Run 'katnip install' to restore it, or switch it to a 'path' dependency to edit it`,
            );
    }
}

/** Resolves against `manifestText` and, only if that succeeds, writes everything. */
async function apply(project: Project, io: PkgIO, manifestText: string, load: PackageLoader): Promise<Lockfile> {
    const next: Project = { ...project, manifestText, manifest: parseManifest(manifestText) };
    const resolution = await resolveDependencies(next, load, io);
    const lock = toLockfile(resolution);
    await writeLibs(project.dir, io, resolution);
    await writeText(io, join(project.dir, LOCK_FILE), stringifyLock(lock));
    if (manifestText !== project.manifestText) await writeText(io, join(project.dir, MANIFEST_FILE), manifestText);
    return lock;
}

async function writeLibs(rootDir: string, io: PkgIO, resolution: Resolution): Promise<void> {
    const remote = [...resolution.values()].filter((lib) => lib.files);
    for (const lib of remote) await io.writeTree(join(rootDir, LIBS_DIR, lib.name), lib.files!);
    await removeStaleLibs(rootDir, io, new Set(remote.map((lib) => lib.name)));
}

/** `libs/` is tool-owned, so anything there that isn't a locked remote library goes. */
async function removeStaleLibs(rootDir: string, io: PkgIO, keep: ReadonlySet<string>): Promise<void> {
    const libsDir = join(rootDir, LIBS_DIR);
    for (const name of await io.listDirs(libsDir)) if (!keep.has(name)) await io.remove(join(libsDir, name));
}

/** `libs/` is rebuilt by `katnip install`, so it stays out of Git. Only touches projects that use Git. */
async function ignoreLibs(rootDir: string, io: PkgIO): Promise<void> {
    const path = join(rootDir, ".gitignore");
    const current = await readText(io, path);
    if (current === null && (await io.readFile(join(rootDir, ".git", "HEAD"))) === null) return;
    const lines = (current ?? "").split(/\r?\n/).map((line) => line.trim());
    if (lines.some((line) => line === `${LIBS_DIR}/` || line === LIBS_DIR || line === `/${LIBS_DIR}/` || line === `/${LIBS_DIR}`)) return;
    const separator = current && !current.endsWith("\n") ? "\n" : "";
    await writeText(io, path, `${current ?? ""}${separator}${LIBS_DIR}/\n`);
}

function requireLock(project: Project): Lockfile {
    if (!project.lock) throw new PackageError("missing-lock", `no ${LOCK_FILE} yet. Run 'katnip add' to add a library, or 'katnip update' to resolve [dependencies]`);
    return project.lock;
}

function replaceQuestion(name: string, from: string | undefined, to: string): string {
    if (!from) return `Replace ${name} with ${to}?`;
    const older = compareVersions(parseVersion(to)!, parseVersion(from)!) < 0;
    return `Replace ${name} ${from} → ${to}?${older ? " This is a downgrade." : ""}`;
}
