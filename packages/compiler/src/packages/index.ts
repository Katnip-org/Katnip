/**
 * @fileoverview Katnip packages: manifests, lock files, `.kpkg` archives, resolution and the package commands.
 * Pure: hosts supply all I/O through `PkgIO` (async, for commands) and `ReadTextSync` (for compiles).
 */

export { PackageError, type PackageErrorCode } from "./errors.js";
export type { PkgIO } from "./io.js";
export { DEFAULT_LIMITS, readPackage, type ArchiveLimits, type Package } from "./archive.js";
export { LIBS_DIR, LOCK_FILE, MANIFEST_FILE, parseManifest, toPackageName, type Dependency, type Manifest } from "./manifest.js";
export { isPathSource, parseLock, type LockedLib, type Lockfile } from "./lockfile.js";
export { loadProject, type Project } from "./project.js";
export { add, install, remove, update, verify, type AddOptions, type AddResult, type AddTarget, type InstallOptions } from "./installer.js";
export { pack, type PackResult } from "./pack.js";
export { findProjectDir, isPackageSpecifier, packageResolver, type ReadTextSync } from "./importResolver.js";
export { treeHash } from "./treeHash.js";
