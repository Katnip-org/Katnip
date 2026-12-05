/**
 * @fileoverview Path handling for the pure core, which can't use node:path.
 * Hosts may pass Windows paths; everything returned uses `/`, which every host accepts.
 */

export const toSlashes = (path: string): string => path.replace(/\\/g, "/");

/** Joins and normalizes, keeping a leading `/` or drive letter. `..` never climbs above the root. */
export function join(...parts: string[]): string {
    const path = toSlashes(parts.filter(Boolean).join("/"));
    const root = rootOf(path);
    const segments: string[] = [];
    for (const segment of path.slice(root.length).split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment === ".." && segments.length && segments[segments.length - 1] !== "..") segments.pop();
        else if (segment !== ".." || !root) segments.push(segment);
    }
    return root + segments.join("/") || ".";
}

/** The parent folder. A root (`/`, `C:/`) is its own parent, so upward searches can stop there. */
export function dirname(path: string): string {
    const normalized = join(path);
    const root = rootOf(normalized);
    const slash = normalized.lastIndexOf("/");
    if (slash < root.length) return root || ".";
    return normalized.slice(0, slash);
}

/** `/`, `C:/` or empty for a relative path. */
const rootOf = (path: string): string => /^([A-Za-z]:)?\//.exec(path)?.[0] ?? "";

export const basename = (path: string): string => join(path).split("/").pop()!;

/** The path from `from` to `to`, both absolute or both relative to the same place. */
export function relative(from: string, to: string): string {
    // A root ("/", "C:/") splits with an empty last segment, which would otherwise count as a folder to climb out of
    const a = join(from).split("/").filter((s, i) => s || i === 0);
    const b = join(to).split("/").filter((s, i) => s || i === 0);
    let common = 0;
    while (common < a.length && common < b.length && a[common] === b[common]) common++;
    const up = a.slice(common).filter((s) => s !== ".").map(() => "..");
    return [...up, ...b.slice(common)].join("/") || ".";
}

/** Whether `path` is `root` or inside it. */
export function isInside(path: string, root: string): boolean {
    const rel = relative(root, path);
    return rel === "." || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

export const isAbsolute = (path: string): boolean => /^([A-Za-z]:)?[\\/]/.test(path) || /^[A-Za-z]:$/.test(path);
