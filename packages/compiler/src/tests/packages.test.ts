import { test } from "node:test";
import assert from "node:assert/strict";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import { compileToSb3 } from "../index.js";
import { isBlock, type Block, type Sb3Project } from "../codegen/SB3TypeDefs.js";
import { readPackage } from "../packages/archive.js";
import { parseManifest } from "../packages/manifest.js";
import { removeDependency, setDependency } from "../packages/manifestEdit.js";
import { parseLock } from "../packages/lockfile.js";
import { join, relative } from "../packages/paths.js";
import { satisfies } from "../packages/semver.js";
import { treeHash } from "../packages/treeHash.js";
import { add, install, loadProject, pack, packageResolver, remove, verify, PackageError, type PkgIO, type PackageErrorCode } from "../packages/index.js";
import { virtualResolver } from "./helpers.js";

/** Package I/O over an in-memory file system, with `urls` standing in for the network. */
class MemoryIO implements PkgIO {
    readonly files = new Map<string, Uint8Array>();
    readonly urls = new Map<string, Uint8Array>();
    fetches = 0;

    async fetch(url: string) {
        this.fetches++;
        const bytes = this.urls.get(url);
        if (!bytes) throw new Error("404");
        return bytes;
    }
    async readFile(path: string) {
        return this.files.get(join(path)) ?? null;
    }
    async writeFile(path: string, bytes: Uint8Array) {
        this.files.set(join(path), bytes);
    }
    async readTree(dir: string, skip: (path: string) => boolean = () => false) {
        const tree = new Map<string, Uint8Array>();
        const prefix = `${join(dir)}/`;
        for (const [path, bytes] of this.files) {
            if (!path.startsWith(prefix)) continue;
            const relative = path.slice(prefix.length);
            const parts = relative.split("/");
            if (parts.some((_, i) => skip(parts.slice(0, i + 1).join("/")))) continue;
            tree.set(relative, bytes);
        }
        return tree;
    }
    async listDirs(dir: string) {
        const prefix = `${join(dir)}/`;
        const names = [...this.files.keys()].filter((p) => p.startsWith(prefix) && p.slice(prefix.length).includes("/"));
        return [...new Set(names.map((p) => p.slice(prefix.length).split("/")[0]!))];
    }
    async writeTree(dir: string, files: ReadonlyMap<string, Uint8Array>) {
        await this.remove(dir);
        for (const [path, bytes] of files) this.files.set(join(dir, path), bytes);
    }
    async remove(dir: string) {
        const prefix = `${join(dir)}/`;
        for (const path of [...this.files.keys()]) if (path.startsWith(prefix)) this.files.delete(path);
    }

    write(path: string, text: string) {
        this.files.set(join(path), strToU8(text));
    }
    text(path: string) {
        const bytes = this.files.get(join(path));
        return bytes && strFromU8(bytes);
    }
    readSync = (path: string) => this.text(path) ?? null;
    /** Every text file, keyed by path, for the compiler's virtual resolver. */
    sources() {
        return Object.fromEntries([...this.files].filter(([p]) => p.endsWith(".knip")).map(([p, b]) => [p, strFromU8(b)]));
    }
}

async function rejectsWith(promise: Promise<unknown>, code: PackageErrorCode, message?: RegExp) {
    await assert.rejects(promise, (err: unknown) => {
        assert.ok(err instanceof PackageError, String(err));
        assert.equal(err.code, code, err.message);
        if (message) assert.match(err.message, message);
        return true;
    });
}

const manifest = (name: string, version: string, extra = "") =>
    `[package]\nname = "${name}"\nversion = "${version}"\n${extra}`;
const library = (name: string, version: string, namespace: string, deps = "") =>
    manifest(name, version, `\n[library]\nentry = "src/lib.knip"\nnamespace = "${namespace}"\n${deps ? `\n[dependencies]\n${deps}\n` : ""}`);

/** Packs a library from source files and serves it at `url`. */
async function publish(io: MemoryIO, url: string, files: Record<string, string>) {
    const dir = `/authors/${url.split("/").pop()}`;
    for (const [path, text] of Object.entries(files)) io.write(join(dir, path), text);
    const { bytes } = await pack(await loadProject(dir, io), io);
    io.urls.set(url, bytes);
}

const VEC_URL = "https://example.test/vector-math.kpkg";
const TRIG_URL = "https://example.test/trig.kpkg";

async function gameWith(io: MemoryIO, source = "") {
    io.write("/game/katnip.toml", manifest("game", "1.0.0"));
    io.write("/game/main.knip", source);
    return loadProject("/game", io);
}

test("relative paths from a filesystem root don't climb out of it", () => {
    assert.equal(relative("/", "/vec-1.2.0.kpkg"), "vec-1.2.0.kpkg");
    assert.equal(relative("C:/", "C:/libs/vec"), "libs/vec");
    assert.equal(relative("/proj", "/proj/a/b"), "a/b");
    assert.equal(relative("/proj/a", "/proj/b"), "../b");
});

// --- semver ---

test("caret, tilde, >= and exact ranges", () => {
    assert.ok(satisfies("0.2.9", "^0.2.0"));
    assert.ok(!satisfies("0.3.0", "^0.2.0"));
    assert.ok(satisfies("1.9.0", "^1.2.3"));
    assert.ok(!satisfies("2.0.0", "^1.2.3"));
    assert.ok(!satisfies("0.0.4", "^0.0.3"));
    assert.ok(satisfies("1.2.9", "~1.2.3"));
    assert.ok(!satisfies("1.3.0", "~1.2.3"));
    assert.ok(satisfies("5.0.0", ">=1.0.0"));
    assert.ok(satisfies("1.0.0", "1.0.0"));
    assert.ok(!satisfies("1.0.1", "=1.0.0"));
    assert.ok(!satisfies("1.1.0-beta", "^1.0.0"), "a prerelease only matches its own release line");
});

// --- manifest ---

test("a manifest validates names, versions, entries and dependency forms", () => {
    assert.throws(() => parseManifest(manifest("Vector", "0.1.0")), /not a valid package name/);
    assert.throws(() => parseManifest(manifest("v", "1.0")), /not SemVer/);
    assert.throws(() => parseManifest(`${manifest("v", "1.0.0")}\n[library]\nentry = "../x.knip"\nnamespace = "v"`), /inside the project/);
    assert.throws(() => parseManifest(`${manifest("v", "1.0.0")}\n[dependencies]\ntrig = { version = "^1.0.0" }`), /both 'version' and 'source'/);
    const parsed = parseManifest(library("v", "1.0.0", "v", `physics = { path = "./dev-libs/physics" }`));
    assert.deepEqual(parsed.dependencies, [{ name: "physics", path: "./dev-libs/physics", version: undefined, source: undefined, prefix: undefined }]);
});

test("dependency edits keep the author's comments and layout", () => {
    const original = `# my game\n[package]\nname = "game" # the name\nversion = "1.0.0"\n\n[dependencies]\n# physics comes first\nphysics = { path = "./p" }\n\n[metadata]\nnote = "keep"\n`;
    const added = setDependency(original, { name: "trig", version: "^0.2.0", source: "https://x.test/t.kpkg" });
    assert.match(added, /# physics comes first\nphysics = \{ path = "\.\/p" \}\ntrig = \{ version = "\^0\.2\.0", source = "https:\/\/x\.test\/t\.kpkg" \}\n\n\[metadata\]/);
    assert.match(added, /name = "game" # the name/);
    assert.equal(removeDependency(added, "trig"), original);
});

// --- archive ---

test("a packed library round-trips, without its libs/ or lock", async () => {
    const io = new MemoryIO();
    io.write("/vm/libs/trig/katnip.toml", "stale");
    io.write("/vm/katnip.lock", "lock-version = 1");
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec"), "src/lib.knip": "public proc f() -> void {}" });
    const pkg = readPackage(io.urls.get(VEC_URL)!, "vm");
    assert.deepEqual([...pkg.files.keys()].sort(), ["katnip.toml", "src/lib.knip"]);
    assert.equal(pkg.manifest.library.namespace, "vec");
});

test("archives that escape, collide or lack a manifest are rejected", () => {
    const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
    const lib = library("x", "1.0.0", "x");
    const code = (bytes: Uint8Array) => {
        try {
            readPackage(bytes, "x.kpkg");
        } catch (err) {
            return (err as PackageError).code;
        }
        return null;
    };
    assert.equal(code(zip({ "katnip.toml": lib, "src/lib.knip": "", "../evil.knip": "" })), "path-escape");
    assert.equal(code(zip({ "katnip.toml": lib, "src/lib.knip": "", "src/Lib.knip": "" })), "case-collision");
    assert.equal(code(zip({ "src/lib.knip": "" })), "missing-manifest");
    assert.equal(code(zip({ "katnip.toml": lib, "src/lib.knip": "", "big.txt": "a".repeat(100_000) })), "suspicious-ratio");
    assert.equal(code(strToU8("not a zip")), "bad-archive");
});

test("pack swaps path dependencies for their sources and refuses path-only ones", async () => {
    const io = new MemoryIO();
    io.write("/vm/katnip.toml", library("vector-math", "0.1.0", "vec", `trig = { path = "./dev/trig", version = "^0.2.0", source = "${TRIG_URL}" }`));
    io.write("/vm/src/lib.knip", "");
    io.write("/vm/dev/trig/katnip.toml", library("trig", "0.2.0", "trig"));
    const { fileName, bytes } = await pack(await loadProject("/vm", io), io);
    assert.equal(fileName, "vector-math-0.1.0.kpkg");
    const files = unzipSync(bytes);
    assert.ok(!Object.keys(files).some((f) => f.startsWith("dev/")), "the path dependency's folder stays out");
    assert.match(strFromU8(files["katnip.toml"]!), new RegExp(`trig = \\{ version = "\\^0\\.2\\.0", source = "${TRIG_URL}" \\}`));
    assert.match(io.text("/vm/katnip.toml")!, /path = "\.\/dev\/trig"/, "the working manifest is untouched");

    io.write("/vm/katnip.toml", library("vector-math", "0.1.0", "vec", `trig = { path = "./dev/trig" }`));
    await rejectsWith(pack(await loadProject("/vm", io), io), "no-source", /trig has no source/);
});

// --- integrity ---

test("the tree hash ignores line endings in text files and junk files", async () => {
    const lf = new Map([["src/lib.knip", strToU8("a\nb\n")], ["costume.png", strToU8("\r\n")]]);
    const crlf = new Map([["src/lib.knip", strToU8("a\r\nb\r\n")], ["costume.png", strToU8("\r\n")], [".DS_Store", strToU8("x")]]);
    assert.equal(await treeHash(lf), await treeHash(crlf));
    assert.notEqual(await treeHash(lf), await treeHash(new Map([["src/lib.knip", strToU8("a\nb\n")], ["costume.png", strToU8("\n")]])));
});

// --- resolution and commands ---

test("add installs a library and its transitive dependency flat, and locks both", async () => {
    const io = new MemoryIO();
    await publish(io, TRIG_URL, { "katnip.toml": library("trig", "0.2.3", "trig"), "src/lib.knip": "" });
    await publish(io, VEC_URL, {
        "katnip.toml": library("vector-math", "0.1.0", "vec", `trig = { version = "^0.2.0", source = "${TRIG_URL}" }`),
        "src/lib.knip": "",
    });
    io.write("/game/.git/HEAD", "ref: main");
    const result = await add(await gameWith(io), io, { source: VEC_URL });
    assert.ok("added" in result);

    assert.match(io.text("/game/katnip.toml")!, /vector-math = \{ version = "\^0\.1\.0", source = "https:\/\/example\.test\/vector-math\.kpkg" \}/);
    const lock = parseLock(io.text("/game/katnip.lock")!);
    assert.deepEqual(lock.libs.map((l) => [l.name, l.version, l.requiredBy]), [["trig", "0.2.3", ["vector-math"]], ["vector-math", "0.1.0", ["@root"]]]);
    assert.ok(io.text("/game/libs/trig/src/lib.knip") !== undefined);
    assert.match(io.text("/game/.gitignore")!, /^libs\/$/m);
    await verify(await loadProject("/game", io), io);
});

test("a version conflict names both requirers and changes nothing", async () => {
    const io = new MemoryIO();
    const TRIG3 = "https://example.test/trig3.kpkg";
    await publish(io, TRIG_URL, { "katnip.toml": library("trig", "0.2.3", "trig"), "src/lib.knip": "" });
    await publish(io, TRIG3, { "katnip.toml": library("trig", "0.3.1", "trig"), "src/lib.knip": "" });
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec", `trig = { version = "^0.3.0", source = "${TRIG3}" }`), "src/lib.knip": "" });
    const PHYS = "https://example.test/physics.kpkg";
    await publish(io, PHYS, { "katnip.toml": library("physics", "1.0.0", "phys", `trig = { version = "^0.2.0", source = "${TRIG_URL}" }`), "src/lib.knip": "" });

    await add(await gameWith(io), io, { source: VEC_URL });
    const before = io.text("/game/katnip.toml");
    await rejectsWith(add(await loadProject("/game", io), io, { source: PHYS }), "version-conflict", /'physics' needs 'trig \^0\.2\.0', but 'trig 0\.3\.1' is installed \(required by 'vector-math'\)/);
    assert.equal(io.text("/game/katnip.toml"), before);
});

test("two libraries with one prefix are a conflict the root fixes with `prefix`", async () => {
    const io = new MemoryIO();
    const OTHER = "https://example.test/math-utils.kpkg";
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "mu"), "src/lib.knip": "" });
    await publish(io, OTHER, { "katnip.toml": library("math-utils", "0.1.0", "mu"), "src/lib.knip": "" });
    await add(await gameWith(io), io, { source: VEC_URL });
    await rejectsWith(add(await loadProject("/game", io), io, { source: OTHER }), "prefix-conflict", /both use prefix 'mu'/);

    io.write("/game/katnip.toml", io.text("/game/katnip.toml")!.replace(`source = "${VEC_URL}"`, `source = "${VEC_URL}", prefix = "vm"`));
    await add(await loadProject("/game", io), io, { source: OTHER });
});

test("a path dependency wins its name over a remote copy", async () => {
    const io = new MemoryIO();
    await publish(io, TRIG_URL, { "katnip.toml": library("trig", "0.2.3", "trig"), "src/lib.knip": "" });
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec", `trig = { version = "^0.2.0", source = "${TRIG_URL}" }`), "src/lib.knip": "" });
    io.write("/game/dev-libs/trig/katnip.toml", library("trig", "0.2.9", "trig"));
    io.write("/game/dev-libs/trig/src/lib.knip", "");
    await add(await gameWith(io), io, { source: VEC_URL });
    await add(await loadProject("/game", io), io, { path: "dev-libs/trig" });

    const trig = parseLock(io.text("/game/katnip.lock")!).libs.find((l) => l.name === "trig")!;
    assert.deepEqual([trig.version, trig.source, trig.hash, trig.requiredBy.sort()], ["0.2.9", "path:dev-libs/trig", undefined, ["@root", "vector-math"]]);
    assert.equal(io.text("/game/libs/trig/katnip.toml"), undefined, "a path dependency isn't copied into libs/");
});

test("remove prunes orphans without the network", async () => {
    const io = new MemoryIO();
    await publish(io, TRIG_URL, { "katnip.toml": library("trig", "0.2.3", "trig"), "src/lib.knip": "" });
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec", `trig = { version = "^0.2.0", source = "${TRIG_URL}" }`), "src/lib.knip": "" });
    await add(await gameWith(io), io, { source: VEC_URL });
    const fetches = io.fetches;
    await remove(await loadProject("/game", io), io, "vector-math");
    assert.equal(io.fetches, fetches);
    assert.deepEqual(parseLock(io.text("/game/katnip.lock")!).libs, []);
    assert.equal(await io.listDirs("/game/libs").then((d) => d.length), 0);
});

test("build verification catches an edited library, and install restores it", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec"), "src/lib.knip": "public proc f() -> void {}" });
    await add(await gameWith(io), io, { source: VEC_URL });

    io.write("/game/libs/vector-math/src/lib.knip", "public proc g() -> void {}");
    await rejectsWith(verify(await loadProject("/game", io), io), "hash-mismatch", /libs\/vector-math does not match katnip\.lock/);
    await install(await loadProject("/game", io), io);
    await verify(await loadProject("/game", io), io);

    await io.remove("/game/libs");
    await rejectsWith(verify(await loadProject("/game", io), io), "missing-lib", /katnip install/);
});

test("a lock out of date with the manifest blocks the build", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec"), "src/lib.knip": "" });
    await add(await gameWith(io), io, { source: VEC_URL });
    io.write("/game/katnip.toml", io.text("/game/katnip.toml")!.replace("^0.1.0", "^0.2.0"));
    await rejectsWith(verify(await loadProject("/game", io), io), "stale-lock", /outside \^0\.2\.0/);
});

// --- compiling against packages ---

async function buildGame(io: MemoryIO, source: string) {
    io.write("/game/main.knip", source);
    const resolve = packageResolver("/game/main.knip", virtualResolver(io.sources()), io.readSync);
    const { errors, sb3 } = compileToSb3(source, { path: "/game/main.knip", resolve });
    const messages = errors.filter((e) => e.severity === "error").map((e) => e.message);
    return { messages, project: sb3 && (JSON.parse(strFromU8(unzipSync(sb3)["project.json"]!)) as Sb3Project) };
}

/** Every block in the project, or in one target. */
const blocks = (project: Sb3Project, target?: string): Block[] =>
    project.targets.filter((t) => target === undefined || t.name === target).flatMap((t) => Object.values(t.blocks).filter(isBlock));

const VEC_SOURCE = `
private total: num = 0;
public shared: num = 0;
public proc scale(n: num) -> num { total += n; return total * 2; }
public proc ping() -> void { events.broadcast("go"); }
`;

test("a package's globals, procs and broadcasts carry its prefix; the root's don't", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec"), "src/lib.knip": VEC_SOURCE });
    await add(await gameWith(io), io, { source: VEC_URL });

    const { messages, project } = await buildGame(io, `
        import "vector-math";
        public total: num = 1;
        sprite Main { events.onFlag() { total = vec.scale(2); vec.ping(); } }
    `);
    assert.deepEqual(messages, []);
    const stage = project!.targets[0]!;
    const variables = Object.values(stage.variables).map((v) => v[0]);
    assert.ok(variables.includes("vec.total") && variables.includes("total"), variables.join(", "));
    assert.ok(Object.values(stage.broadcasts).includes("vec.go"));
    const proccodes = blocks(project!)
        .filter((b) => b.opcode === "procedures_prototype")
        .map((b) => (b.mutation as { proccode: string }).proccode);
    assert.ok(proccodes.some((p) => p.startsWith("vec.scale")), proccodes.join(", "));
});

test("`as` aliases and `as *` never change emitted names", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec"), "src/lib.knip": VEC_SOURCE });
    await add(await gameWith(io), io, { source: VEC_URL });

    const aliased = await buildGame(io, `import "vector-math" as v;\nsprite Main { events.onFlag() { looks.say(Str(v.scale(1))); } }`);
    assert.deepEqual(aliased.messages, []);
    assert.ok(Object.values(aliased.project!.targets[0]!.variables).some((v) => v[0] === "vec.total"));

    const globbed = await buildGame(io, `import "vector-math" as *;\nsprite Main { events.onFlag() { shared = scale(1); } }`);
    assert.deepEqual(globbed.messages, []);
    const names = Object.values(globbed.project!.targets[0]!.variables).map((v) => v[0]);
    assert.ok(names.includes("vec.shared") && !names.includes("shared"), names.join(", "));
});

test("a library sprite imported under another name is emitted, and referenced, under it", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, {
        "katnip.toml": library("vector-math", "0.1.0", "vec"),
        "src/lib.knip": `sprite Cat { events.onFlag() { looks.show(); } }\nsprite Dog { events.onFlag() { motion.goTo("Cat"); } }`,
    });
    await add(await gameWith(io), io, { source: VEC_URL });

    const { messages, project } = await buildGame(io, `import Cat as Kitty, Dog from "vector-math";`);
    assert.deepEqual(messages, []);
    assert.deepEqual(project!.targets.map((t) => t.name).sort(), ["Dog", "Kitty", "Stage"]);
    const menu = blocks(project!, "Dog").find((b) => b.opcode === "motion_goto_menu")!;
    assert.equal(menu.fields.TO![0], "Kitty");
});

test("a package import must be declared by the importing package", async () => {
    const io = new MemoryIO();
    await publish(io, TRIG_URL, { "katnip.toml": library("trig", "0.2.3", "trig"), "src/lib.knip": "public proc sin() -> num { return 0; }" });
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec", `trig = { version = "^0.2.0", source = "${TRIG_URL}" }`), "src/lib.knip": "" });
    await add(await gameWith(io), io, { source: VEC_URL });

    const { messages } = await buildGame(io, `import "trig";`);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /'trig' isn't listed in \[dependencies\]/);
});

test("a package imports its own files by path, but nothing outside its folder", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, {
        "katnip.toml": library("vector-math", "0.1.0", "vec"),
        "src/lib.knip": `import "./util.knip"; import "../../../secret.knip"; public proc two() -> num { return util.one() * 2; }`,
        "src/util.knip": "public proc one() -> num { return 1; }",
    });
    await add(await gameWith(io), io, { source: VEC_URL });
    io.write("/game/secret.knip", "public proc leak() -> num { return 0; }");

    const { messages } = await buildGame(io, `import "vector-math";`);
    assert.equal(messages.length, 1, messages.join("\n"));
    assert.match(messages[0]!, /'..\/..\/..\/secret.knip' is outside its package's folder/);
});

test("a project file named like a package's prefix keeps its variables apart", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec"), "src/lib.knip": VEC_SOURCE });
    await add(await gameWith(io), io, { source: VEC_URL });
    io.write("/game/vec.knip", "private total: num = 5;\npublic proc bump() -> num { total += 1; return total; }");

    const { messages, project } = await buildGame(io, `
        import "vector-math" as v;
        import "./vec.knip";
        public a: num = 0;
        sprite Main { events.onFlag() { a = v.scale(2) + vec.bump(); } }
    `);
    assert.deepEqual(messages, []);
    const variables = Object.values(project!.targets[0]!.variables).map((v) => v[0]);
    assert.ok(variables.includes("vec.total") && variables.includes("vec_1.total"), variables.join(", "));
});

test("a file can't be imported both as a package and by path", async () => {
    const io = new MemoryIO();
    await publish(io, VEC_URL, { "katnip.toml": library("vector-math", "0.1.0", "vec"), "src/lib.knip": VEC_SOURCE });
    await add(await gameWith(io), io, { source: VEC_URL });

    const { messages } = await buildGame(io, `import "vector-math"; import "./libs/vector-math/src/lib.knip" as copy;`);
    assert.equal(messages.length, 1, messages.join("\n"));
    assert.match(messages[0]!, /is already imported as the package 'vec'/);
});
