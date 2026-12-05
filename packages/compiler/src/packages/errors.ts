/** The spec's error names. Stable, so hosts and tests can match on them instead of on wording. */
export type PackageErrorCode =
    // manifest and lock
    | "invalid-manifest"
    | "missing-manifest"
    | "invalid-name"
    | "invalid-lock"
    | "missing-lock"
    | "stale-lock"
    // archive validation
    | "bad-archive"
    | "path-escape"
    | "link-entry"
    | "too-large"
    | "too-many-files"
    | "suspicious-ratio"
    | "case-collision"
    // resolution
    | "name-mismatch"
    | "version-mismatch"
    | "version-conflict"
    | "prefix-conflict"
    | "fetch-failed"
    | "no-source"
    | "not-a-dependency"
    // imports and builds
    | "undeclared-dependency"
    | "not-a-project"
    | "missing-lib"
    | "hash-mismatch";

export class PackageError extends Error {
    constructor(
        readonly code: PackageErrorCode,
        message: string,
    ) {
        super(message);
        this.name = "PackageError";
    }
}
