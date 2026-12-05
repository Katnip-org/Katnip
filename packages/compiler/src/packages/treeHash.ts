/**
 * @fileoverview The `sha256-tree:` hash of an installed library. It hashes the extracted files, not the zip bytes,
 * so `libs/<name>/` can be re-checked at any time; text line endings are normalized so Git's autocrlf can't break it.
 */

import { basename } from "./paths.js";

export const TEXT_EXTS = new Set([".knip", ".toml", ".json", ".txt", ".md", ".csv", ".svg"]);
export const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

const PREFIX = "sha256-tree:";

/** @param files - Paths relative to the library folder, `/`-separated. */
export async function treeHash(files: ReadonlyMap<string, Uint8Array>): Promise<string> {
    const encoder = new TextEncoder();
    const entries: { path: Uint8Array; line: string }[] = [];
    for (const [rawPath, bytes] of files) {
        if (IGNORED_NAMES.has(basename(rawPath))) continue;
        const path = rawPath.replace(/\\/g, "/").normalize("NFC");
        const content = TEXT_EXTS.has(extension(path)) ? crlfToLf(bytes) : bytes;
        entries.push({ path: encoder.encode(path), line: `${path}\0${await sha256Hex(content)}` });
    }
    entries.sort((a, b) => compareBytes(a.path, b.path));
    return PREFIX + (await sha256Hex(encoder.encode(entries.map((e) => e.line).join("\n"))));
}

const extension = (path: string): string => {
    const name = basename(path);
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot).toLowerCase() : "";
};

function crlfToLf(bytes: Uint8Array): Uint8Array {
    const out = new Uint8Array(bytes.length);
    let length = 0;
    for (let i = 0; i < bytes.length; i++) if (!(bytes[i] === 0x0d && bytes[i + 1] === 0x0a)) out[length++] = bytes[i]!;
    return out.subarray(0, length);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return a.length - b.length;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
