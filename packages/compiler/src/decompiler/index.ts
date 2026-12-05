import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";

import type { Sb3Project } from "../codegen/SB3TypeDefs.js";
import { MANIFEST_FILE, toPackageName } from "../packages/manifest.js";
import { Decompiler } from "./Decompiler.js";

/** Decompiles .sb3 bytes to .knip source. Stage variables become top-level globals, each sprite a `sprite` block. */
export function decompileSb3(sb3: Uint8Array): string {
    return decompileProject(readProject(unzipSync(sb3, { filter: (f) => f.name === "project.json" })));
}

export function decompileProject(project: Sb3Project): string {
    return new Decompiler().decompile(project);
}

/**
 * Decompiles .sb3 bytes to a .kpkg: a zip of main.knip plus every costume and sound under assets/.
 * With `split`, each sprite gets its own `<Sprite>.knip`, which main.knip imports.
 * Its katnip.toml has `[package]` only: a decompiled project is a project, not a library.
 */
export function decompileSb3ToKpkg(sb3: Uint8Array, options: { split?: boolean; name?: string } = {}): Uint8Array {
    const files = unzipSync(sb3);
    const decompiler = new Decompiler(files);
    const project = readProject(files);
    const sources = options.split ? decompiler.decompileSplit(project) : { "main.knip": decompiler.decompile(project) };
    const pkg: Zippable = { [MANIFEST_FILE]: strToU8(projectManifest(options.name ?? "project")) };
    for (const [name, source] of Object.entries(sources)) pkg[name] = strToU8(source);
    for (const { path, md5ext } of decompiler.assets) pkg[path.slice(2)] = files[md5ext]!;
    return zipSync(pkg);
}

const projectManifest = (name: string): string => `[package]\nname = ${JSON.stringify(toPackageName(name))}\nversion = "0.1.0"\n`;

function readProject(files: Record<string, Uint8Array>): Sb3Project {
    const json = files["project.json"];
    if (!json) throw new Error("not an sb3: project.json is missing");
    return JSON.parse(strFromU8(json)) as Sb3Project;
}
