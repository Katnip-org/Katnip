import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { PkgIO } from "../packages/index.js";

/** Package I/O over the local file system and `fetch`. */
export class NodePkgIO implements PkgIO {
    async fetch(url: string): Promise<Uint8Array> {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
        return new Uint8Array(await response.arrayBuffer());
    }

    async readFile(file: string): Promise<Uint8Array | null> {
        try {
            return await readFile(file);
        } catch (err) {
            if (isMissing(err)) return null;
            throw err;
        }
    }

    async writeFile(file: string, bytes: Uint8Array): Promise<void> {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, bytes);
    }

    /** Links are never followed, so a tree can't reach outside its folder. */
    async readTree(dir: string, skip: (relative: string) => boolean = () => false): Promise<Map<string, Uint8Array>> {
        const files = new Map<string, Uint8Array>();
        const walk = async (relative: string): Promise<void> => {
            let entries;
            try {
                entries = await readdir(path.join(dir, relative), { withFileTypes: true });
            } catch (err) {
                if (isMissing(err)) return;
                throw err;
            }
            for (const entry of entries) {
                const child = relative ? `${relative}/${entry.name}` : entry.name;
                if (skip(child)) continue;
                if (entry.isDirectory()) await walk(child);
                else if (entry.isFile()) files.set(child, await readFile(path.join(dir, child)));
            }
        };
        await walk("");
        return files;
    }

    async listDirs(dir: string): Promise<string[]> {
        try {
            return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
        } catch (err) {
            if (isMissing(err)) return [];
            throw err;
        }
    }

    /** Writes next to `dir`, then swaps it in with renames, so `dir` is never left half-written. */
    async writeTree(dir: string, files: ReadonlyMap<string, Uint8Array>): Promise<void> {
        const staging = `${dir}.tmp-${randomUUID()}`;
        const old = `${dir}.old-${randomUUID()}`;
        try {
            await mkdir(staging, { recursive: true });
            for (const [relative, bytes] of files) await this.writeFile(path.join(staging, relative), bytes);

            let existed = true;
            try {
                await rename(dir, old);
            } catch (err) {
                if (!isMissing(err)) throw err;
                existed = false;
            }
            try {
                await rename(staging, dir);
            } catch (err) {
                // Put the previous copy back rather than leave no library at all
                if (existed) await rename(old, dir);
                throw err;
            }
            if (existed) await rm(old, { recursive: true, force: true });
        } finally {
            await rm(staging, { recursive: true, force: true });
        }
    }

    async remove(dir: string): Promise<void> {
        await rm(dir, { recursive: true, force: true });
    }
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === "ENOENT";
