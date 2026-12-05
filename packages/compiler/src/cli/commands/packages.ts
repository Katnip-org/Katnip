import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import type { Argv, CommandModule } from "yargs";

import { NodePkgIO, readTextSync } from "../../node/index.js";
import {
    add,
    DEFAULT_LIMITS,
    findProjectDir,
    install,
    isPathSource,
    loadProject,
    pack,
    PackageError,
    remove,
    update,
    verify,
    type AddTarget,
    type ArchiveLimits,
    type Lockfile,
    type Project,
} from "../../packages/index.js";

const io = new NodePkgIO();

const addCommand: CommandModule<any, any> = {
    command: "add [source]",
    describe: "Add a library from a .kpkg URL or file, or a library folder with --path",
    builder: (yargs: Argv) =>
        limitOptions(yargs)
            .positional("source", { describe: "An https:// URL or a path to a .kpkg", type: "string" })
            .option("path", { describe: "Add the library folder at this path, read in place", type: "string" })
            .option("yes", { alias: "y", describe: "Replace an existing dependency without asking", type: "boolean", default: false })
            .check((argv) => {
                if (!argv.source === !argv.path) throw new Error("Give either a .kpkg source or --path <dir>");
                return true;
            }),
    handler: handle(async (argv) => {
            const project = await currentProject();
            let target: AddTarget;
            if (argv.path !== undefined) target = { path: projectRelative(project, argv.path) };
            else if (/^[a-z]+:\/\//i.test(argv.source)) target = { source: argv.source };
            else target = { source: projectRelative(project, argv.source) };

            const result = await add(project, io, target, { limits: limitsFrom(argv), confirm: argv.yes ? undefined : confirm });
            if ("cancelled" in result) return console.log("Nothing changed.");
            const version = result.lock.libs.find((lib) => lib.name === result.added.name)?.version;
            console.log(`Added ${result.added.name} ${version}`);
            printLock(result.lock);
        }),
};

const installCommand: CommandModule<any, any> = {
    command: "install",
    describe: "Rebuild libs/ exactly from katnip.lock",
    builder: (yargs: Argv) => limitOptions(yargs),
    handler: handle(async (argv) => {
            const lock = await install(await currentProject(), io, { limits: limitsFrom(argv) });
            console.log(`Installed ${count(lock.libs.length, "library", "libraries")}.`);
        }),
};

const removeCommand: CommandModule<any, any> = {
    command: "remove <name>",
    describe: "Remove a dependency and whatever only it needed",
    builder: (yargs: Argv) => yargs.positional("name", { describe: "The package name", type: "string", demandOption: true }),
    handler: handle(async (argv) => {
            const lock = await remove(await currentProject(), io, argv.name);
            console.log(`Removed ${argv.name}.`);
            printLock(lock);
        }),
};

const updateCommand: CommandModule<any, any> = {
    command: "update [name]",
    describe: "Re-fetch sources and re-resolve within the declared version ranges",
    builder: (yargs: Argv) => limitOptions(yargs).positional("name", { describe: "Only re-fetch this library", type: "string" }),
    handler: handle(async (argv) => {
            const lock = await update(await currentProject(), io, argv.name, { limits: limitsFrom(argv) });
            printLock(lock);
        }),
};

const packCommand: CommandModule<any, any> = {
    command: "pack",
    describe: "Build <name>-<version>.kpkg from the current library",
    builder: (yargs: Argv) => limitOptions(yargs),
    handler: handle(async (argv) => {
            const project = await currentProject();
            const { fileName, bytes } = await pack(project, io, limitsFrom(argv));
            await writeFile(path.join(project.dir, fileName), bytes);
            console.log(`Wrote ${fileName}`);
        }),
};

export const packageCommands = [addCommand, installCommand, removeCommand, updateCommand, packCommand];

/**
 * What `build` checks before compiling `entryPath`. Prints the problem and returns false if the build must stop.
 * A file outside any project has no libraries to check.
 */
export async function verifyPackages(entryPath: string): Promise<boolean> {
    const dir = findProjectDir(path.dirname(entryPath), readTextSync());
    if (!dir) return true;
    return run(async () => verify(await loadProject(dir, io), io));
}

/** A yargs handler for a package command. */
function handle(command: (argv: any) => Promise<unknown>): (argv: any) => Promise<void> {
    return async (argv) => {
        await run(() => command(argv));
    };
}

/** Runs a package operation, printing a PackageError as `error[code]: message`. Returns whether it succeeded. */
async function run(operation: () => Promise<unknown>): Promise<boolean> {
    try {
        await operation();
        return true;
    } catch (err) {
        if (!(err instanceof PackageError)) throw err;
        console.error(`error[${err.code}]: ${err.message}`);
        process.exitCode = 1;
        return false;
    }
}

async function currentProject(): Promise<Project> {
    const dir = findProjectDir(process.cwd(), readTextSync());
    if (!dir) throw new PackageError("not-a-project", "no katnip.toml here or in any folder above. Create one with a [package] section first");
    return loadProject(dir, io);
}

/** A path the user typed, relative to where they typed it, as the project-relative path the manifest stores. */
const projectRelative = (project: Project, typed: string): string =>
    path.relative(project.dir, path.resolve(typed)).split(path.sep).join("/") || ".";

async function confirm(question: string): Promise<boolean> {
    if (!process.stdin.isTTY) {
        console.error(`${question} Pass --yes to replace it without asking.`);
        return false;
    }
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim());
    } finally {
        prompt.close();
    }
}

function printLock(lock: Lockfile): void {
    for (const lib of [...lock.libs].sort((a, b) => a.name.localeCompare(b.name)))
        console.log(`  ${lib.name} ${lib.version}${isPathSource(lib.source) ? ` (${lib.source})` : ""}`);
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The spec's archive limits are defaults; these flags raise them. */
function limitOptions(yargs: Argv): Argv {
    return yargs
        .option("max-size", { describe: "Largest .kpkg to accept, in MB", type: "number", default: DEFAULT_LIMITS.maxCompressedBytes / MB })
        .option("max-unpacked-size", { describe: "Largest unpacked library to accept, in MB", type: "number", default: DEFAULT_LIMITS.maxUncompressedBytes / MB })
        .option("max-files", { describe: "Most files a library may contain", type: "number", default: DEFAULT_LIMITS.maxFiles });
}

function limitsFrom(argv: any): ArchiveLimits {
    return {
        maxCompressedBytes: argv.maxSize * MB,
        maxUncompressedBytes: argv.maxUnpackedSize * MB,
        maxFiles: argv.maxFiles,
        maxRatio: DEFAULT_LIMITS.maxRatio,
    };
}

const MB = 1024 * 1024;
