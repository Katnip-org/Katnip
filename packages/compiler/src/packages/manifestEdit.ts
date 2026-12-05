/**
 * @fileoverview Edits `[dependencies]` in a manifest's text. The manifest is hand-written, so edits touch only the
 * one entry and keep the author's comments and layout; re-serializing the whole file would throw both away.
 */

import { PackageError } from "./errors.js";
import { parseManifest, type Dependency } from "./manifest.js";

/** Adds `dep`, or replaces the entry of the same name. */
export function setDependency(text: string, dep: Dependency): string {
    const lines = splitLines(text);
    removeEntry(lines, dep.name);

    const entry = `${dep.name} = ${inlineTable(dep)}`;
    const table = findTable(lines, (header) => header === "dependencies");
    if (table) {
        let at = table.end;
        while (at > table.start + 1 && lines[at - 1]!.trim() === "") at--;
        lines.splice(at, 0, entry);
    } else {
        while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
        lines.push("", "[dependencies]", entry, "");
    }
    return verified(joinLines(lines, text), dep.name, true);
}

export function removeDependency(text: string, name: string): string {
    const lines = splitLines(text);
    removeEntry(lines, name);
    return verified(joinLines(lines, text), name, false);
}

/** Drops `name = {...}` from `[dependencies]`, or a whole `[dependencies.name]` table. */
function removeEntry(lines: string[], name: string): void {
    const sub = findTable(lines, (header) => unquote(header) === `dependencies.${name}`);
    if (sub) {
        lines.splice(sub.start, sub.end - sub.start);
        return;
    }
    const table = findTable(lines, (header) => header === "dependencies");
    if (!table) return;
    const key = new RegExp(`^\\s*(${name}|"${name}"|'${name}')\\s*=`);
    for (let i = table.end - 1; i > table.start; i--) if (key.test(lines[i]!)) lines.splice(i, 1);
}

/** The header line's index and the index after the table's last line. */
function findTable(lines: string[], matches: (header: string) => boolean): { start: number; end: number } | null {
    const start = lines.findIndex((line) => {
        const header = tableHeader(line);
        return header !== null && matches(header);
    });
    if (start < 0) return null;
    let end = start + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
    return { start, end };
}

function tableHeader(line: string): string | null {
    const match = /^\s*\[\s*([^\[\]]+?)\s*\]\s*(#.*)?$/.exec(line);
    return match ? match[1]!.replace(/\s*\.\s*/g, ".") : null;
}

const unquote = (header: string): string => header.replace(/["']/g, "");

function inlineTable(dep: Dependency): string {
    const fields = (["path", "version", "source", "prefix"] as const)
        .filter((key) => dep[key] !== undefined)
        .map((key) => `${key} = ${JSON.stringify(dep[key])}`);
    return `{ ${fields.join(", ")} }`;
}

/** Re-parses the result, so a layout this editor doesn't understand fails loudly instead of corrupting the file. */
function verified(text: string, name: string, present: boolean): string {
    const found = parseManifest(text).dependencies.some((dep) => dep.name === name);
    if (found !== present)
        throw new PackageError("invalid-manifest", `couldn't update '${name}' in katnip.toml automatically; edit [dependencies] by hand`);
    return text;
}

const splitLines = (text: string): string[] => text.split(/\r?\n/);

const joinLines = (lines: string[], original: string): string => lines.join(original.includes("\r\n") ? "\r\n" : "\n");
