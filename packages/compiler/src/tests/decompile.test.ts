import { test } from "node:test";
import assert from "node:assert/strict";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { checkSource, compileToSb3, decompileProject, decompileSb3, decompileSb3ToKpkg } from "../index.js";
import { minimalProject, minimalSprite, minimalStage, type Block, type BlockMap, type Scalar } from "../codegen/SB3TypeDefs.js";

function build(source: string): Uint8Array {
    const { errors, sb3 } = compileToSb3(source);
    assert.ok(sb3, errors.map((e) => e.message).join("\n"));
    return sb3;
}

function expectChecks(knip: string): void {
    const errors = checkSource(knip).filter((e) => e.severity === "error");
    assert.deepEqual(errors.map((e) => `${e.message} @${e.location?.line}`), [], knip);
}

function opcodes(sb3: Uint8Array): Set<string> {
    const project = JSON.parse(strFromU8(unzipSync(sb3)["project.json"]!));
    return new Set(project.targets.flatMap((t: { blocks: BlockMap }) =>
        Object.values(t.blocks).flatMap((b) => ("opcode" in b ? [b.opcode] : []))));
}

const dense = `
public score: num = 0;
public names: list<str> = ["a", "b"];

sprite Cat {
    private lives: num = 9;

    proc hop(@warp = true, height: num, loud: bool) -> void {
        motion.changeY(height);
        if (loud) { looks.say("hop"); }
    }

    events.onFlag() {
        motion.goTo(0, 0);
        motion.point(motion.Target.MOUSE);
        looks.setEffect(looks.GraphicEffect.GHOST, 50);
        hop(10, true);
        forever {
            if (sensing.keyPressed(Key.SPACE) && !sensing.mouseDown()) { lives -= 1; }
            elif (score > 10) { stop(StopType.ALL); }
            else { wait(math.random(1, 3)); }
        }
    }
    events.onKey(Key.a) {
        names.add(f"lives: {lives}");
        looks.say(names[1]);
        score = math.sqrt(len("abc"));
    }
    events.onBroadcast("go") {
        while (lives < 3) { lives += 1; }
        clone.create(clone.CloneTarget.MYSELF);
    }
    clone.onStart() { clone.delete(); }
}
`;

test("a compiled project decompiles to source that rebuilds the same blocks", () => {
    const sb3 = build(dense);
    const knip = decompileSb3(sb3);
    expectChecks(knip);
    assert.deepEqual(opcodes(build(knip)), opcodes(sb3));

    assert.match(knip, /public score: any = 0;/);
    assert.match(knip, /public names: list<any> = \["a", "b"\];/);
    assert.match(knip, /proc hop\(@warp = true, height: any, loud: bool\) -> void \{/);
    assert.match(knip, /\} elif \(score > 10\) \{/);
    assert.match(knip, /names\.add\(f"lives: \{lives\}"\);/);
    assert.match(knip, /events\.onKey\(Key\.a\) \{/);
    assert.match(knip, /clone\.create\(clone\.CloneTarget\.MYSELF\);/);
    assert.doesNotMatch(knip, /_tempKeys/);
});

test("Scratch-only blocks and names are translated or flagged", () => {
    const blocks: BlockMap = {
        hat: { opcode: "event_whenflagclicked", next: "rep", parent: null, inputs: {}, fields: {}, shadow: false, topLevel: true, x: 0, y: 0 },
        rep: { opcode: "control_repeat", next: "until", parent: "hat", inputs: { TIMES: [1, [6, "10"]], SUBSTACK: [2, "move"] }, fields: {}, shadow: false, topLevel: false },
        move: { opcode: "motion_movesteps", next: null, parent: "rep", inputs: { STEPS: [1, [4, "5"]] }, fields: {}, shadow: false, topLevel: false },
        until: { opcode: "control_repeat_until", next: "wait", parent: "rep", inputs: { CONDITION: [2, "touch"], SUBSTACK: [2, "say"] }, fields: {}, shadow: false, topLevel: false },
        touch: { opcode: "sensing_touchingobject", next: null, parent: "until", inputs: { TOUCHINGOBJECTMENU: [1, "menu"] }, fields: {}, shadow: false, topLevel: false },
        menu: { opcode: "sensing_touchingobjectmenu", next: null, parent: "touch", inputs: {}, fields: { TOUCHINGOBJECTMENU: ["_edge_", null] }, shadow: true, topLevel: false },
        say: { opcode: "looks_say", next: null, parent: "until", inputs: { MESSAGE: [3, [12, "my var", "v1"], [10, ""]] }, fields: {}, shadow: false, topLevel: false },
        wait: { opcode: "control_wait_until", next: "note", parent: "until", inputs: {}, fields: {}, shadow: false, topLevel: false },
        note: { opcode: "music_playNoteForBeats", next: null, parent: "wait", inputs: {}, fields: {}, shadow: false, topLevel: false },
    };
    const sprite = { ...minimalSprite("Sprite 1", 1), blocks };
    sprite.variables = { v1: ["my var", "hello"] };
    const project = { ...minimalProject(), targets: [minimalStage(), sprite] };

    const knip = decompileProject(project);
    expectChecks(knip.replace(/^\s*# unsupported.*\n/gm, ""));
    assert.match(knip, /sprite Sprite_1 as "Sprite 1" \{\n    private my_var: any = "hello";/);
    assert.match(knip, /repeat \(10\) \{\n\s+motion\.forward\(5\);\n\s+\}/);
    assert.match(knip, /while \(!sensing\.touching\(sensing\.TouchTarget\.EDGE\)\) \{\n\s+looks\.say\(my_var\);/);
    assert.match(knip, /while \(true\) \{\}/);
    assert.match(knip, /# unsupported: music_playNoteForBeats/);
});

type Partial = { opcode: string } & Record<string, unknown>;

/** A one-sprite project from terse blocks; `next`/`parent` default to null, the rest to empty. */
function project(blocks: Record<string, Partial>, variables: Record<string, [string, Scalar]> = {}, lists: Record<string, [string, Scalar[]]> = {}) {
    const full: BlockMap = {};
    for (const [id, b] of Object.entries(blocks))
        full[id] = { next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...b } as Block;
    const sprite = { ...minimalSprite("S", 1), blocks: full, variables, lists };
    return { ...minimalProject(), targets: [minimalStage(), sprite] };
}

/** `define p` (warp) running `body`, plus a green-flag script that calls it. */
function procProject(body: Record<string, Partial>, first: string, variables: Record<string, [string, Scalar]>, lists = {}) {
    const mutation = { tagName: "mutation", children: [], proccode: "p", argumentids: "[]", warp: "true" };
    return project({
        def: { opcode: "procedures_definition", next: first, inputs: { custom_block: [1, "proto"] }, topLevel: true, x: 0, y: 0 },
        proto: { opcode: "procedures_prototype", shadow: true, mutation: { ...mutation, argumentnames: "[]", argumentdefaults: "[]" } },
        hat: { opcode: "event_whenflagclicked", next: "call", topLevel: true, x: 0, y: 500 },
        call: { opcode: "procedures_call", mutation },
        ...body,
    }, variables, lists);
}

test("the stage's onClick is Scratch's stage-click hat, both ways", () => {
    const sb3 = build(`stage { events.onClick() { looks.switchBackdrop(1); } }\nsprite A { }`);
    assert.ok(opcodes(sb3).has("event_whenstageclicked"));
    assert.ok(!opcodes(sb3).has("event_whenthisspriteclicked"));
    assert.match(decompileSb3(sb3), /stage \{[^}]*events\.onClick\(\) \{/);
});

test("a whole list read as a value is Scratch's list reporter, which joins its items", () => {
    const sb3 = build(`sprite A { private l: list<any> = ["a", "b"]; private s: any = ""; events.onFlag() { s = f"/{l}"; } }`);
    assert.match(strFromU8(unzipSync(sb3)["project.json"]!), /\[13,"l","[^"]+"\]/);
    const knip = decompileSb3(sb3);
    assert.match(knip, /s = f"\/\{l\}";/);
    assert.doesNotMatch(knip, /unsupported/);
});

test("a param never takes the name of its own proc or of a proc named after it", () => {
    const proto = (proccode: string, names: string[]) => ({
        opcode: "procedures_prototype", shadow: true,
        mutation: { tagName: "mutation", children: [], proccode, argumentids: JSON.stringify(names), argumentnames: JSON.stringify(names), argumentdefaults: JSON.stringify(names.map(() => "")), warp: "false" },
    });
    const call = (proccode: string, arg?: string) => ({
        opcode: "procedures_call", inputs: arg ? { [arg]: [3, `${arg}Value`, [10, ""]] } : {},
        mutation: { tagName: "mutation", children: [], proccode, argumentids: JSON.stringify(arg ? [arg] : []), warp: "false" },
    });
    const reporter = (name: string) => ({ opcode: "argument_reporter_string_number", fields: { VALUE: [name, null] } });
    // `x %s` takes a param named x (its own name); `a %s` takes b, and a proc named b comes after it
    const knip = decompileProject(project({
        defX: { opcode: "procedures_definition", next: "callX", inputs: { custom_block: [1, "protoX"] }, topLevel: true, x: 0, y: 0 },
        protoX: proto("x %s", ["x"]),
        callX: call("x %s", "x"),
        xValue: reporter("x"),
        defA: { opcode: "procedures_definition", next: "callB", inputs: { custom_block: [1, "protoA"] }, topLevel: true, x: 0, y: 200 },
        protoA: proto("a %s", ["b"]),
        callB: call("b %s", "b"),
        bValue: reporter("b"),
        defB: { opcode: "procedures_definition", inputs: { custom_block: [1, "protoB"] }, topLevel: true, x: 0, y: 400 },
        protoB: proto("b %s", ["v"]),
    }));
    expectChecks(knip);
    assert.match(knip, /proc x\(.*x2: any\) -> void \{\n\s+x\(x2\);/);
    assert.match(knip, /proc a\(.*b2: any\) -> void \{\n\s+b\(b2\);/);
});

test("a trailing stop is dropped and number text is cleaned up", () => {
    const stop = { opcode: "control_stop", fields: { STOP_OPTION: ["this script", null] }, mutation: { tagName: "mutation", children: [], hasnext: "false" } };
    const knip = decompileProject(procProject({
        move: { opcode: "motion_movesteps", next: "end", inputs: { STEPS: [3, "add", [4, ""]] } },
        add: { opcode: "operator_add", inputs: { NUM1: [1, [4, "1.50"]], NUM2: [1, [4, "2"]] } },
        end: stop,
    }, "move", {}));
    expectChecks(knip);
    assert.match(knip, /proc p\(@warp = true\) -> void \{\n {8}motion\.forward\(1\.5 \+ 2\);\n {4}\}/);
});

test("a stop that isn't last, or stops more than this script, is kept", () => {
    const stop = (option: string) => ({ opcode: "control_stop", fields: { STOP_OPTION: [option, null] }, mutation: { tagName: "mutation", children: [], hasnext: "false" } });
    const knip = decompileProject(procProject({
        if: { opcode: "control_if", next: "all", inputs: { CONDITION: [2, "down"], SUBSTACK: [2, "early"] } },
        down: { opcode: "sensing_mousedown" },
        early: stop("this script"),
        all: stop("all"),
    }, "if", {}));
    expectChecks(knip);
    assert.match(knip, /if \(sensing\.mouseDown\(\)\) \{\n {12}stop\(StopType\.THIS_SCRIPT\);\n {8}\}\n {8}stop\(StopType\.ALL\);/);
});

test("else holding only an if becomes elif", () => {
    const knip = decompileProject(procProject({
        if: { opcode: "control_if_else", inputs: { CONDITION: [2, "a"], SUBSTACK: [2, "s1"], SUBSTACK2: [2, "if2"] } },
        a: { opcode: "sensing_mousedown" },
        s1: { opcode: "looks_show" },
        if2: { opcode: "control_if_else", inputs: { CONDITION: [2, "b"], SUBSTACK: [2, "s2"], SUBSTACK2: [2, "s3"] } },
        b: { opcode: "operator_not", inputs: { OPERAND: [2, "eq"] } },
        eq: { opcode: "operator_equals", inputs: { OPERAND1: [3, [12, "v", "v1"], [10, ""]], OPERAND2: [1, [10, "2"]] } },
        s2: { opcode: "looks_hide" },
        s3: { opcode: "pen_clear" },
    }, "if", { v1: ["v", 0] }));
    expectChecks(knip);
    assert.match(knip, /if \(sensing\.mouseDown\(\)\) \{\n {12}looks\.show\(\);\n {8}\} elif \(v != 2\) \{\n {12}looks\.hide\(\);\n {8}\} else \{\n {12}pen\.clear\(\);\n {8}\}/);
});

test("list indices, joins and casts", () => {
    const knip = decompileProject(procProject({
        say: { opcode: "looks_say", next: "del", inputs: { MESSAGE: [3, "join", [10, ""]] } },
        join: { opcode: "operator_join", inputs: { STRING1: [1, [10, "n={"]], STRING2: [3, "item", [10, ""]] } },
        item: { opcode: "data_itemoflist", fields: { LIST: ["li", "l1"] }, inputs: { INDEX: [1, [7, "last"]] } },
        del: { opcode: "data_deleteoflist", next: "move", fields: { LIST: ["li", "l1"] }, inputs: { INDEX: [1, [7, "all"]] } },
        move: { opcode: "motion_movesteps", inputs: { STEPS: [3, "len", [4, ""]] } },
        len: { opcode: "operator_length", inputs: { STRING: [3, [12, "v", "v1"], [10, ""]] } },
    }, "say", { v1: ["v", "abc"] }, { l1: ["li", [1, 2]] }));
    expectChecks(knip);
    assert.match(knip, /looks\.say\(f"n=\\\{\{li\[li\.length\(\)\]\}"\);/);
    assert.match(knip, /li\.clear\(\);/);
    assert.match(knip, /motion\.forward\(len\(v\)\);/);
});

test("a repeat count the loop body changes is read once, like Scratch does", () => {
    const knip = decompileProject(procProject({
        rep: { opcode: "control_repeat", inputs: { TIMES: [3, "len", [6, ""]], SUBSTACK: [2, "push"] } },
        len: { opcode: "data_lengthoflist", fields: { LIST: ["li", "l1"] } },
        push: { opcode: "data_addtolist", fields: { LIST: ["li", "l1"] }, inputs: { ITEM: [1, [10, "x"]] } },
    }, "rep", {}, { l1: ["li", []] }));
    expectChecks(knip);
    assert.match(knip, /repeat \(li\.length\(\)\) \{/);
    assert.ok(opcodes(build(knip)).has("control_repeat"));
});

test("a for each counts with its own variable, unless the loop would shadow it", () => {
    const loop = (field: [string, string]) => ({
        loop: { opcode: "control_for_each", fields: { VARIABLE: field }, inputs: { VALUE: [1, [6, "3"]], SUBSTACK: [2, "move"] } },
        move: { opcode: "motion_movesteps", parent: "loop", inputs: { STEPS: [1, [4, "1"]] } },
    });
    const inScript = decompileProject(project({
        hat: { opcode: "event_whenflagclicked", next: "loop", topLevel: true, x: 0, y: 0 },
        ...loop(["v", "v1"]),
    }, { v1: ["v", 0] }));
    expectChecks(inScript);
    assert.match(inScript, /for \(v, 3\) \{\n\s+motion\.forward\(1\);/);

    const inProc = decompileProject(procProject(loop(["v", "v1"]), "loop", { v1: ["v", 0] }));
    expectChecks(inProc);
    assert.match(inProc, /for \(i, 3\) \{\n\s+v = i;/);

    const global = project({ hat: { opcode: "event_whenflagclicked", next: "loop", topLevel: true, x: 0, y: 0 }, ...loop(["g", "g1"]) });
    global.targets[0]!.variables = { g1: ["g", 0] };
    const knip = decompileProject(global);
    expectChecks(knip);
    assert.match(knip, /for \(i, 3\) \{\n\s+g = i;/);
});

test("a .kpkg carries every costume and sound and rebuilds the same assets", () => {
    const sb3 = build(`sprite Cat { events.onFlag() { looks.show(); } }`);
    const pkg = unzipSync(decompileSb3ToKpkg(sb3));
    const knip = strFromU8(pkg["main.knip"]!);
    assert.match(knip, /costume "\.\/assets\/stage\/[^"]+";/);
    assert.match(knip, /costume "\.\/assets\/Cat\/[^"]+";/);

    const { errors, sb3: rebuilt } = compileToSb3(knip, {
        path: "/pkg/main.knip",
        readAsset: (specifier) => pkg[specifier.replace(/^\.\//, "")] ?? null,
    });
    assert.ok(rebuilt, errors.map((e) => e.message).join("\n"));
    const assetsOf = (bytes: Uint8Array) => Object.keys(unzipSync(bytes)).filter((f) => f !== "project.json").sort();
    assert.deepEqual(assetsOf(rebuilt), assetsOf(sb3));
});

test("a split .kpkg puts each sprite in its own file and rebuilds the same project", () => {
    const sb3 = build(`public g: num = 1;\nsprite Cat { events.onFlag() { g += 1; } }\nsprite main { events.onFlag() { looks.say(Str(g)); } }`);
    const pkg = unzipSync(decompileSb3ToKpkg(sb3, { split: true }));
    const text = (name: string) => strFromU8(pkg[name]!);
    // "main" is taken by the entry file, so that sprite's file gets a suffix
    assert.deepEqual(Object.keys(pkg).filter((f) => f.endsWith(".knip")).sort(), ["Cat.knip", "globals.knip", "main.knip", "main2.knip"]);
    assert.match(text("globals.knip"), /^public g: any = 1;/);
    assert.match(text("main.knip"), /^import "\.\/globals\.knip" as \*;\nimport "\.\/Cat\.knip" as \*;\nimport "\.\/main2\.knip" as \*;\n/);
    assert.match(text("main2.knip"), /^import "\.\/globals\.knip" as \*;\n\nsprite main \{/);
    // Each sprite file stands on its own
    const own = (name: string) => checkSource(text(name), {
        path: `/pkg/${name}`,
        resolve: (specifier) => (pkg[specifier.slice(2)] ? { path: `/pkg/${specifier.slice(2)}`, source: text(specifier.slice(2)) } : null),
        readAsset: (specifier) => pkg[specifier.replace(/^\.\//, "")] ?? null,
    }).filter((e) => e.severity === "error");
    assert.deepEqual(own("Cat.knip"), []);

    const { errors, sb3: rebuilt } = compileToSb3(text("main.knip"), {
        path: "/pkg/main.knip",
        resolve: (specifier) => (pkg[specifier.slice(2)] ? { path: `/pkg/${specifier.slice(2)}`, source: text(specifier.slice(2)) } : null),
        readAsset: (specifier) => pkg[specifier.replace(/^\.\//, "")] ?? null,
    });
    assert.ok(rebuilt, errors.map((e) => e.message).join("\n"));
    const targetsOf = (bytes: Uint8Array) => JSON.parse(strFromU8(unzipSync(bytes)["project.json"]!)).targets
        .map((t: { name: string; variables: Record<string, [string]> }) => [t.name, Object.values(t.variables).map((v) => v[0])]);
    // Same targets, and the stage keeps `g` under its own name
    assert.deepEqual(targetsOf(rebuilt), targetsOf(sb3));
});

test("an asset missing from the sb3 is noted and skipped, not fatal", () => {
    const files = unzipSync(build(`sprite Cat { events.onFlag() { looks.show(); } }`));
    const project = JSON.parse(strFromU8(files["project.json"]!));
    const costume = project.targets.find((t: { isStage: boolean }) => !t.isStage).costumes[0];
    delete files[costume.md5ext];
    const knip = strFromU8(unzipSync(decompileSb3ToKpkg(zipSync(files)))["main.knip"]!);
    assert.match(knip, new RegExp(`# missing from the sb3: costume "${costume.name}"`));
});

test("asset names that can't be file names keep their exact Scratch name, each in its own file", () => {
    const files = unzipSync(build(`sprite Cat { events.onFlag() { looks.switchCostume("kartnap"); looks.switchBackdrop(looks.Backdrop.NEXT); } }`));
    const project = JSON.parse(strFromU8(files["project.json"]!));
    const cat = project.targets.find((t: { isStage: boolean }) => !t.isStage);
    const before = cat.costumes[0].name;
    assert.equal(before, "kartnap");
    // A font sprite's glyphs: all four clean up to "_" as file names
    const names = ["my cat", "|", "_", "/"];
    cat.costumes = names.map((name) => ({ ...cat.costumes[0], name }));
    for (const b of Object.values(cat.blocks) as Block[])
        if (b.opcode === "looks_costume" && b.fields.COSTUME![0] === before) b.fields.COSTUME![0] = "my cat";
    files["project.json"] = strToU8(JSON.stringify(project));

    const pkg = unzipSync(decompileSb3ToKpkg(zipSync(files)));
    const knip = strFromU8(pkg["main.knip"]!);
    assert.match(knip, /costume "\.\/assets\/Cat\/my_cat\.svg" as "my cat";/);
    assert.match(knip, /costume "\.\/assets\/Cat\/_\.svg" as "\|";/);
    assert.match(knip, /costume "\.\/assets\/Cat\/__2\.svg" as "_";/);
    assert.match(knip, /costume "\.\/assets\/Cat\/__3\.svg" as "\/";/);
    assert.match(knip, /looks\.switchCostume\("my cat"\);/);
    assert.match(knip, /looks\.switchBackdrop\(looks\.Backdrop\.NEXT\);/);
    const { errors, sb3 } = compileToSb3(knip, { path: "/pkg/main.knip", readAsset: (s) => pkg[s.replace(/^\.\//, "")] ?? null });
    assert.ok(sb3, errors.map((e) => e.message).join("\n"));
    const rebuilt = JSON.parse(strFromU8(unzipSync(sb3)["project.json"]!)).targets.find((t: { isStage: boolean }) => !t.isStage);
    assert.deepEqual(rebuilt.costumes.map((c: { name: string }) => c.name), names);
});

test("TurboWarp's `is compiled?` check survives, instead of folding to false", () => {
    const knip = decompileProject(project({
        hat: { opcode: "event_whenflagclicked", next: "if", topLevel: true, x: 0, y: 0 },
        if: { opcode: "control_if", inputs: { CONDITION: [2, "not"], SUBSTACK: [2, "say"] } },
        not: { opcode: "operator_not", inputs: { OPERAND: [2, "arg"] } },
        arg: { opcode: "argument_reporter_boolean", fields: { VALUE: ["is compiled?", null] } },
        say: { opcode: "looks_say", inputs: { MESSAGE: [1, [10, "Play on TurboWarp"]] } },
    }));
    expectChecks(knip);
    assert.match(knip, /if \(!sensing\.turboWarp\(sensing\.TurboWarpCheck\.COMPILED\)\) \{/);
    // ...and builds back to the very block TurboWarp looks for, unwrapped in the boolean slot
    const blocks = Object.values(JSON.parse(strFromU8(unzipSync(build(knip))["project.json"]!)).targets[1].blocks) as Block[];
    const arg = blocks.find((b) => b.opcode === "argument_reporter_boolean")!;
    assert.deepEqual(arg.fields.VALUE, ["is compiled?", null]);
    assert.equal(blocks.find((b) => b.opcode === "operator_not")!.inputs.OPERAND![0], 2);
});

test("a sprite whose name isn't an identifier keeps it, since blocks look sprites up by name", () => {
    const files = unzipSync(build(`sprite Text { events.onFlag() { looks.say(Str(sensing.getProperty("x position", "Text"))); } }`));
    const project = JSON.parse(strFromU8(files["project.json"]!));
    project.targets[1].name = "Text & Cloud";
    files["project.json"] = strToU8(JSON.stringify(project).replace(/"Text"/g, '"Text & Cloud"'));
    const pkg = unzipSync(decompileSb3ToKpkg(zipSync(files)));
    const knip = strFromU8(pkg["main.knip"]!);
    assert.match(knip, /sprite Text_Cloud as "Text & Cloud" \{/);
    const { errors, sb3 } = compileToSb3(knip, { path: "/pkg/main.knip", readAsset: (s) => pkg[s.slice(2)] ?? null });
    assert.ok(sb3, errors.map((e) => e.message).join("\n"));
    assert.equal(JSON.parse(strFromU8(unzipSync(sb3)["project.json"]!)).targets[1].name, "Text & Cloud");
});

test("a cloud variable comes back as `cloud`, keeping its exact name and flag", () => {
    const files = unzipSync(build(`sprite Cat { }`));
    const project = JSON.parse(strFromU8(files["project.json"]!));
    project.targets[0].variables = { c1: ["☁ PLAYER 1", 0, true], c2: ["☁ score", 0, true] };
    files["project.json"] = strToU8(JSON.stringify(project));
    const knip = strFromU8(unzipSync(decompileSb3ToKpkg(zipSync(files)))["main.knip"]!);
    assert.match(knip, /public cloud PLAYER_1 as "PLAYER 1": any = 0;/);
    assert.match(knip, /public cloud score: any = 0;/);
    const { errors, sb3 } = compileToSb3(knip, { path: "/pkg/main.knip", readAsset: (s) => unzipSync(decompileSb3ToKpkg(zipSync(files)))[s.slice(2)] ?? null });
    assert.ok(sb3, errors.map((e) => e.message).join("\n"));
    const stage = JSON.parse(strFromU8(unzipSync(sb3)["project.json"]!)).targets[0];
    assert.deepEqual(Object.values(stage.variables), [["☁ PLAYER 1", 0, true], ["☁ score", 0, true]]);
});

test("turn left becomes a negated turn", () => {
    const knip = decompileProject(project({
        hat: { opcode: "event_whenflagclicked", next: "lit", topLevel: true, x: 0, y: 0 },
        lit: { opcode: "motion_turnleft", next: "expr", parent: "hat", inputs: { DEGREES: [1, [4, "120"]] } },
        expr: { opcode: "motion_turnleft", parent: "lit", inputs: { DEGREES: [3, "add", [4, ""]] } },
        add: { opcode: "operator_add", parent: "expr", inputs: { NUM1: [1, [4, "1"]], NUM2: [1, [4, "2"]] } },
    }));
    expectChecks(knip);
    assert.match(knip, /motion\.turn\(-120\);/);
    assert.match(knip, /motion\.turn\(-\(1 \+ 2\)\);/);
});

test("a stage script uses the renamed global, not its raw Scratch name", () => {
    const p = project({});
    p.targets[0] = {
        ...p.targets[0]!,
        variables: { g1: ["stage", 0] },
        blocks: {
            hat: { opcode: "event_whenflagclicked", next: "set", parent: null, inputs: {}, fields: {}, shadow: false, topLevel: true, x: 0, y: 0 },
            set: { opcode: "data_setvariableto", next: null, parent: "hat", inputs: { VALUE: [1, [10, "1"]] }, fields: { VARIABLE: ["stage", "g1"] }, shadow: false, topLevel: false },
        },
    };
    const knip = decompileProject(p);
    expectChecks(knip);
    assert.match(knip, /stage2 = 1;/);
});

test("rejects bytes without a project.json", () => {
    assert.throws(() => decompileSb3(new Uint8Array([80, 75, 5, 6, ...new Array(18).fill(0)])), /project\.json/);
});

test("sound blocks and a pointed whole number survive a round trip", () => {
    const knip = decompileSb3(build(`public v: num = 0;
sprite Cat { events.onFlag() { sound.play("boing"); v = math.random(0.0, 1.0); } }`));
    expectChecks(knip);
    assert.match(knip, /sound\.play\("boing"\)/);
    assert.match(knip, /math\.random\(0\.0, 1\.0\)/);
});
