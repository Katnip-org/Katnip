/**
 * @fileoverview The `.kpkg` format: a ZIP holding one library with `katnip.toml` at its root.
 * Every archive is validated in memory before anything reaches disk. The central directory is read by hand
 * because the checks need what fflate doesn't expose (encryption flags, symlink attributes, declared sizes).
 */

import { inflateSync, zipSync, type Zippable } from "fflate";

import { PackageError } from "./errors.js";
import { LIBS_DIR, LOCK_FILE, MANIFEST_FILE, parseManifest, requireLibrary, type LibraryManifest } from "./manifest.js";
import { isAbsolute, join } from "./paths.js";

export interface ArchiveLimits {
    maxCompressedBytes: number;
    maxUncompressedBytes: number;
    maxFiles: number;
    maxRatio: number;
}

export const DEFAULT_LIMITS: ArchiveLimits = {
    maxCompressedBytes: 20 * 1024 * 1024,
    maxUncompressedBytes: 100 * 1024 * 1024,
    maxFiles: 2000,
    maxRatio: 100,
};

/** A validated package: its manifest and every file, keyed by `/`-separated path relative to the library root. */
export interface Package {
    manifest: LibraryManifest;
    files: Map<string, Uint8Array>;
}

/** Validates and extracts a `.kpkg`. Its own `libs/` and `katnip.lock` are dropped: only the root project's count. */
export function readPackage(bytes: Uint8Array, where: string, limits: ArchiveLimits = DEFAULT_LIMITS): Package {
    if (bytes.length > limits.maxCompressedBytes)
        throw new PackageError("too-large", `${where} is ${megabytes(bytes.length)}, over the ${megabytes(limits.maxCompressedBytes)} limit`);

    const entries = readCentralDirectory(bytes, where).filter((entry) => !entry.name.endsWith("/"));
    if (entries.length > limits.maxFiles)
        throw new PackageError("too-many-files", `${where} has ${entries.length} files, over the ${limits.maxFiles} limit`);

    const total = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (total > limits.maxUncompressedBytes)
        throw new PackageError("too-large", `${where} unpacks to ${megabytes(total)}, over the ${megabytes(limits.maxUncompressedBytes)} limit`);

    const seen = new Set<string>();
    const files = new Map<string, Uint8Array>();
    for (const entry of entries) {
        const path = checkEntry(entry, where, limits);
        const folded = path.toLowerCase();
        if (seen.has(folded)) throw new PackageError("case-collision", `${where} has two files named '${path}' when case is ignored`);
        seen.add(folded);
        if (path === LOCK_FILE || path.startsWith(`${LIBS_DIR}/`)) continue;
        files.set(path, extract(bytes, entry, where));
    }

    const manifestBytes = files.get(MANIFEST_FILE);
    if (!manifestBytes) throw new PackageError("missing-manifest", `${where} has no ${MANIFEST_FILE} at its root`);
    const label = `${where}/${MANIFEST_FILE}`;
    const manifest = requireLibrary(parseManifest(new TextDecoder().decode(manifestBytes), label), label);
    if (!files.has(manifest.library.entry))
        throw new PackageError("missing-manifest", `${where} has no '${manifest.library.entry}', the entry its manifest names`);
    return { manifest, files };
}

/** Zips a library. The caller has already chosen the files and rewritten the manifest. */
export function writePackage(files: ReadonlyMap<string, Uint8Array>): Uint8Array {
    const zippable: Zippable = {};
    for (const [path, bytes] of files) zippable[path] = bytes;
    return zipSync(zippable, { level: 6 });
}

interface CentralEntry {
    name: string;
    flags: number;
    method: number;
    compressedSize: number;
    size: number;
    /** Host system that wrote the entry: 3 is Unix, whose attributes can mark a symlink. */
    madeBy: number;
    externalAttributes: number;
    localHeaderOffset: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const STORE = 0;
const DEFLATE = 8;
const UNIX = 3;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

function readCentralDirectory(bytes: Uint8Array, where: string): CentralEntry[] {
    const bad = (why: string): never => {
        throw new PackageError("bad-archive", `${where} is not a valid .kpkg: ${why}`);
    };
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // The end record sits in the last 22 bytes plus up to 64 KiB of comment
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--)
        if (view.getUint32(i, true) === EOCD_SIGNATURE) {
            eocd = i;
            break;
        }
    if (eocd < 0) bad("it isn't a ZIP archive");
    if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0) bad("multi-volume archives aren't supported");

    const count = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    if (count === 0xffff || offset === 0xffffffff) bad("ZIP64 archives aren't supported");

    const decoder = new TextDecoder("utf-8", { fatal: true });
    const entries: CentralEntry[] = [];
    for (let i = 0; i < count; i++) {
        if (offset + 46 > bytes.length || view.getUint32(offset, true) !== CENTRAL_SIGNATURE) bad("its file list is damaged");
        const nameLength = view.getUint16(offset + 28, true);
        const extraLength = view.getUint16(offset + 30, true);
        const commentLength = view.getUint16(offset + 32, true);
        let name = "";
        try {
            name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
        } catch {
            bad("a file name isn't UTF-8");
        }
        entries.push({
            name,
            flags: view.getUint16(offset + 8, true),
            method: view.getUint16(offset + 10, true),
            compressedSize: view.getUint32(offset + 20, true),
            size: view.getUint32(offset + 24, true),
            madeBy: view.getUint16(offset + 4, true) >> 8,
            externalAttributes: view.getUint32(offset + 38, true),
            localHeaderOffset: view.getUint32(offset + 42, true),
        });
        offset += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

/** Applies the per-entry rules and returns the normalized path. */
function checkEntry(entry: CentralEntry, where: string, limits: ArchiveLimits): string {
    const path = join(entry.name);
    if (isAbsolute(entry.name) || /^[A-Za-z]:/.test(entry.name) || path.split("/").includes("..") || path === ".")
        throw new PackageError("path-escape", `${where} has an entry '${entry.name}' that points outside the package`);
    if (entry.madeBy === UNIX && ((entry.externalAttributes >>> 16) & S_IFMT) === S_IFLNK)
        throw new PackageError("link-entry", `${where} has a link entry '${path}'; links aren't allowed`);
    if (entry.flags & 1) throw new PackageError("bad-archive", `${where} is encrypted; encrypted packages aren't supported`);
    if (entry.method !== STORE && entry.method !== DEFLATE)
        throw new PackageError("bad-archive", `${where} uses an unsupported compression method for '${path}'`);
    if (entry.size > Math.max(entry.compressedSize, 1) * limits.maxRatio)
        throw new PackageError("suspicious-ratio", `'${path}' in ${where} expands more than ${limits.maxRatio}:1`);
    return path;
}

/** Inflates into a buffer of the declared size, so a lying header can't make it allocate more. */
function extract(bytes: Uint8Array, entry: CentralEntry, where: string): Uint8Array {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const at = entry.localHeaderOffset;
    if (at + 30 > bytes.length || view.getUint32(at, true) !== LOCAL_SIGNATURE)
        throw new PackageError("bad-archive", `${where} is damaged at '${entry.name}'`);
    const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
    const data = bytes.subarray(start, start + entry.compressedSize);

    let out: Uint8Array;
    try {
        out = entry.method === STORE ? data.slice() : inflateSync(data, { out: new Uint8Array(entry.size) });
    } catch {
        throw new PackageError("bad-archive", `${where} is damaged at '${entry.name}'`);
    }
    if (out.length !== entry.size) throw new PackageError("bad-archive", `${where} is damaged at '${entry.name}': its size doesn't match`);
    return out;
}

const megabytes = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;
