/**
 * @fileoverview The slice of SemVer 2.0 that manifests use: versions, and ranges written as
 * `^1.2.3`, `~1.2.3`, `>=1.2.3` or an exact `1.2.3` / `=1.2.3`.
 */

export interface Version {
    major: number;
    minor: number;
    patch: number;
    /** Dot-separated identifiers after `-`, empty for a release. */
    prerelease: string[];
}

type Operator = "^" | "~" | ">=" | "=";

interface Range {
    operator: Operator;
    base: Version;
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const RANGE = /^(\^|~|>=|=)?\s*(.+)$/;

export function parseVersion(text: string): Version | null {
    const match = VERSION.exec(text.trim());
    if (!match) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease: match[4] ? match[4].split(".") : [],
    };
}

export const isVersion = (text: string): boolean => parseVersion(text) !== null;

export const isRange = (text: string): boolean => parseRange(text) !== null;

/** Negative when `a` is older than `b`, by SemVer precedence. */
export function compareVersions(a: Version, b: Version): number {
    return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePrerelease(a.prerelease, b.prerelease);
}

/** Whether `version` falls inside `range`. A prerelease only matches a range whose base is the same release line. */
export function satisfies(version: string, range: string): boolean {
    const v = parseVersion(version);
    const r = parseRange(range);
    if (!v || !r) return false;

    if (v.prerelease.length && !sameRelease(v, r.base)) return false;
    if (r.operator === "=") return compareVersions(v, r.base) === 0;
    if (compareVersions(v, r.base) < 0) return false;
    if (r.operator === ">=") return true;
    return compareVersions(v, upperBound(r)) < 0;
}

function parseRange(text: string): Range | null {
    const match = RANGE.exec(text.trim());
    if (!match) return null;
    const base = parseVersion(match[2]!);
    if (!base) return null;
    return { operator: (match[1] as Operator | undefined) ?? "=", base };
}

/** The first version a caret or tilde range excludes. Before 1.0, a caret only spans the leftmost non-zero part. */
function upperBound({ operator, base }: Range): Version {
    const next = (major: number, minor: number, patch: number): Version => ({ major, minor, patch, prerelease: ["0"] });
    if (operator === "~") return next(base.major, base.minor + 1, 0);
    if (base.major > 0) return next(base.major + 1, 0, 0);
    if (base.minor > 0) return next(0, base.minor + 1, 0);
    return next(0, 0, base.patch + 1);
}

const sameRelease = (a: Version, b: Version): boolean => a.major === b.major && a.minor === b.minor && a.patch === b.patch;

/** SemVer rule 11: a release outranks its prereleases; numeric identifiers compare as numbers and rank below text ones. */
function comparePrerelease(a: string[], b: string[]): number {
    if (!a.length || !b.length) return b.length - a.length;
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const order = compareIdentifier(a[i]!, b[i]!);
        if (order) return order;
    }
    return a.length - b.length;
}

function compareIdentifier(a: string, b: string): number {
    const numeric = /^\d+$/;
    if (numeric.test(a) && numeric.test(b)) return Number(a) - Number(b);
    if (numeric.test(a)) return -1;
    if (numeric.test(b)) return 1;
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}
