/**
 * @fileoverview Dependency resolution: breadth-first, flat, one version per name, no backtracking.
 * It only computes what should be installed; the installer writes it.
 */

import { PackageError } from "./errors.js";
import { readText, type PkgIO } from "./io.js";
import { pathSource, ROOT, type Lockfile } from "./lockfile.js";
import { emittedPrefix, MANIFEST_FILE, parseManifest, requireLibrary, type Dependency, type LibraryManifest } from "./manifest.js";
import { join } from "./paths.js";
import type { Project } from "./project.js";
import { compareVersions, parseVersion, satisfies } from "./semver.js";
import { originOf, resolveSource, type Origin, type PackageLoader } from "./sources.js";
import { treeHash } from "./treeHash.js";

export interface ResolvedLib {
    name: string;
    version: string;
    /** Lock form: a URL, a root-relative file path, or `path:<dir>`. */
    source: string;
    manifest: LibraryManifest;
    /** Remote libraries: their files and tree hash. */
    files?: Map<string, Uint8Array>;
    hash?: string;
    /** Path libraries: their folder. */
    dir?: string;
    requiredBy: Set<string>;
    /** Every range a requirer asked for, kept so a later replacement can be checked against all of them. */
    ranges: { range: string; by: string }[];
}

export type Resolution = Map<string, ResolvedLib>;

interface Request {
    dep: Dependency;
    by: string;
    origin: Origin;
    /** Declared inside a fetched package, where `path` means nothing. */
    fromPackage: boolean;
}

/** Throws a PackageError on any conflict; nothing is written either way. */
export async function resolveDependencies(project: Project, load: PackageLoader, io: PkgIO): Promise<Resolution> {
    return new Resolver(project, load, io).run();
}

/** The lock file describing a resolution. */
export function toLockfile(resolution: Resolution): Lockfile {
    return {
        libs: [...resolution.values()].map((lib) => ({
            name: lib.name,
            version: lib.version,
            source: lib.source,
            hash: lib.hash,
            requiredBy: [...lib.requiredBy],
        })),
    };
}

class Resolver {
    private readonly libs: Resolution = new Map();
    private queue: Request[] = [];

    constructor(
        private readonly project: Project,
        private readonly load: PackageLoader,
        private readonly io: PkgIO,
    ) {}

    async run(): Promise<Resolution> {
        const origin: Origin = { kind: "dir", dir: this.project.dir };
        this.queue = this.project.manifest.dependencies.map((dep) => ({ dep, by: ROOT, origin, fromPackage: false }));

        while (this.queue.length) {
            const request = this.queue.shift()!;
            const { dep } = request;
            if (request.fromPackage && dep.source === undefined)
                throw new PackageError("no-source", `'${request.by}' depends on '${dep.name}' by path only, which can't work outside its author's machine`);
            if (dep.path !== undefined && !request.fromPackage) await this.requestPath(request);
            else await this.requestRemote(request);
        }

        this.checkPrefixes();
        return this.libs;
    }

    /** A path dependency always wins its name. */
    private async requestPath(request: Request): Promise<void> {
        const { dep, origin } = request;
        // Only the root project and path dependencies declare paths, and both are folders
        if (origin.kind !== "dir") throw new Error("path dependency outside a folder");
        const dir = join(origin.dir, dep.path!);
        const existing = this.libs.get(dep.name);
        if (existing?.dir === dir) return this.accept(existing, request);
        if (existing?.dir !== undefined)
            throw new PackageError("version-conflict", `'${dep.name}' is a path dependency in two folders: ${existing.source.slice(5)} and ${pathSource(this.project.dir, dir).slice(5)}`);

        const text = await readText(this.io, join(dir, MANIFEST_FILE));
        if (text === null) throw new PackageError("missing-manifest", `path dependency '${dep.name}' has no ${MANIFEST_FILE} in ${dir}`);
        const where = `${dep.path}/${MANIFEST_FILE}`;
        const manifest = requireLibrary(parseManifest(text, where), where);
        this.checkName(dep.name, manifest, dep.path!);

        const lib: ResolvedLib = {
            name: dep.name,
            version: manifest.package.version,
            source: pathSource(this.project.dir, dir),
            manifest,
            dir,
            requiredBy: new Set(),
            ranges: [],
        };
        if (existing) {
            // A remote copy of the same name loses, but only if the path version still fits what it was asked for
            for (const { range, by: requirer } of existing.ranges)
                if (!satisfies(lib.version, range)) this.conflict(dep.name, range, requirer, lib);
            this.replace(existing, lib);
        } else {
            this.libs.set(dep.name, lib);
        }
        this.accept(lib, request);
        this.enqueue(lib, { kind: "dir", dir }, false);
    }

    private async requestRemote(request: Request): Promise<void> {
        const { dep, origin } = request;
        const range = dep.version!;
        const existing = this.libs.get(dep.name);
        if (existing && satisfies(existing.version, range)) return this.accept(existing, request);
        if (existing?.dir !== undefined) this.conflict(dep.name, range, request.by, existing);

        const source = resolveSource(dep.source!, origin, this.project.dir);
        const pkg = await this.load(dep.name, source);
        this.checkName(dep.name, pkg.manifest, source);
        const version = pkg.manifest.package.version;
        if (!satisfies(version, range))
            throw new PackageError("version-mismatch", `${source} has '${dep.name}' ${version}, but ${this.label(request.by)} needs ${range}`);

        const lib: ResolvedLib = {
            name: dep.name,
            version,
            source,
            manifest: pkg.manifest,
            files: pkg.files,
            hash: await treeHash(pkg.files),
            requiredBy: new Set(),
            ranges: [],
        };
        if (existing) {
            const newer = compareVersions(parseVersion(version)!, parseVersion(existing.version)!) > 0;
            if (!newer || !existing.ranges.every((r) => satisfies(version, r.range))) this.conflict(dep.name, range, request.by, existing);
            this.replace(existing, lib);
        } else {
            this.libs.set(dep.name, lib);
        }
        this.accept(lib, request);
        this.enqueue(lib, originOf(source), true);
    }

    /** Records `by` as a requirer. A path dependency that also states a version must meet it. */
    private accept(lib: ResolvedLib, { dep, by }: Request): void {
        if (dep.version !== undefined && !satisfies(lib.version, dep.version)) this.conflict(dep.name, dep.version, by, lib);
        lib.requiredBy.add(by);
        if (dep.version !== undefined) lib.ranges.push({ range: dep.version, by });
    }

    private enqueue(lib: ResolvedLib, origin: Origin, fromPackage: boolean): void {
        for (const dep of lib.manifest.dependencies) this.queue.push({ dep, by: lib.name, origin, fromPackage });
    }

    /**
     * Swaps in a new copy under the same name; the caller has checked it fits every recorded range. The old copy's
     * own dependencies no longer count, so they are withdrawn. The caller queues the new copy's.
     */
    private replace(old: ResolvedLib, lib: ResolvedLib): void {
        lib.ranges = [...old.ranges];
        lib.requiredBy = new Set(old.requiredBy);
        this.libs.set(lib.name, lib);
        this.withdraw(old.name);
    }

    /** Removes everything `name` asked for, then drops libraries nobody requires any more. */
    private withdraw(name: string): void {
        this.queue = this.queue.filter((request) => request.by !== name);
        for (const lib of this.libs.values()) {
            lib.requiredBy.delete(name);
            lib.ranges = lib.ranges.filter((range) => range.by !== name);
        }
        for (const lib of [...this.libs.values()])
            if (lib.requiredBy.size === 0 && this.libs.get(lib.name) === lib) {
                this.libs.delete(lib.name);
                this.withdraw(lib.name);
            }
    }

    private checkName(key: string, manifest: LibraryManifest, where: string): void {
        if (manifest.package.name !== key)
            throw new PackageError("name-mismatch", `'${where}' is the package '${manifest.package.name}', but it is listed as '${key}'. The key must match its name`);
    }

    private checkPrefixes(): void {
        const owners = new Map<string, string>();
        for (const lib of this.libs.values()) {
            const prefix = emittedPrefix(this.project.manifest, lib.manifest);
            const other = owners.get(prefix);
            if (other)
                throw new PackageError("prefix-conflict", `'${other}' and '${lib.name}' both use prefix '${prefix}'. Set 'prefix' on one of them in [dependencies]`);
            owners.set(prefix, lib.name);
        }
    }

    private conflict(name: string, range: string, by: string, installed: ResolvedLib): never {
        const requirers = [...installed.requiredBy].map((requirer) => this.label(requirer)).join(", ") || "nothing yet";
        throw new PackageError(
            "version-conflict",
            `${this.label(by)} needs '${name} ${range}', but '${name} ${installed.version}' is installed (required by ${requirers})`,
        );
    }

    private label(name: string): string {
        return name === ROOT ? (this.project.manifest.package.name ?? "your project") : `'${name}'`;
    }
}
