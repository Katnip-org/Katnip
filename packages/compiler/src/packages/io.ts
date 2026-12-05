/**
 * The only I/O the package system does; each host (CLI, VS Code, web editor) supplies its own.
 * Directory paths are absolute and may use `/` or `\`. Tree paths are relative to the directory and `/`-separated.
 */
export interface PkgIO {
    /** Downloads an https:// URL. Rejects on a network or HTTP error. */
    fetch(url: string): Promise<Uint8Array>;
    /** One file's bytes, or null if it doesn't exist. */
    readFile(path: string): Promise<Uint8Array | null>;
    writeFile(path: string, bytes: Uint8Array): Promise<void>;
    /**
     * Every file under `dir`, or an empty map if `dir` doesn't exist.
     * @param skip - Called with each relative path, folders included; true leaves it (and everything under it) out.
     */
    readTree(dir: string, skip?: (path: string) => boolean): Promise<Map<string, Uint8Array>>;
    /** Names of the folders directly inside `dir`, or none if it doesn't exist. */
    listDirs(dir: string): Promise<string[]>;
    /** Replaces `dir` with exactly `files`. Must be atomic: write elsewhere, then swap into place. */
    writeTree(dir: string, files: ReadonlyMap<string, Uint8Array>): Promise<void>;
    /** Deletes `dir` and everything in it. A missing `dir` is not an error. */
    remove(dir: string): Promise<void>;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export async function readText(io: PkgIO, path: string): Promise<string | null> {
    const bytes = await io.readFile(path);
    return bytes && decoder.decode(bytes);
}

export const writeText = (io: PkgIO, path: string, text: string): Promise<void> => io.writeFile(path, encoder.encode(text));
