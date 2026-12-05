/**
 * @fileoverview Node host for the compiler: file and package import resolution, asset reading and package I/O.
 * Shared by the CLI and the VS Code extension. The core (`@katnip-org/compiler`) never imports this.
 */

export { fileAssetReader, fileResolver, projectResolver, readTextSync, type OpenFiles } from "./files.js";
export { NodePkgIO } from "./NodePkgIO.js";
