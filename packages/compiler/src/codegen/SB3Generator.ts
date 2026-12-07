import { paramType, type IRAsset, type IRExpr, type IRParam, type IRProc, type IRProgram, type IRScript, type IRSprite, type IRStmt } from "../ir/IRNode.js";
import type { AssetTable } from "./assets.js";
import {
    isBlock,
    minimalProject,
    minimalSprite,
    minimalStage,
    type Block,
    type BlockId,
    type BlockMap,
    type Costume,
    type Input,
    type KnownExtension,
    type Primitive,
    type Sb3Project,
    type Scalar,
    type Sound,
    type StopMutation,
    type Target,
    type Uid,
    COSTUME_FORMATS,
} from "./SB3TypeDefs.js";
import { booleanOpcodes, inputSlot, opcodeSlots, type Slot, type ShadowPrimitiveType } from "./scratchDefs.js";
import { KatnipError } from "../utils/ErrorReporter.js";
import { KNOWN_EXTENSION_IDS, opcodePrefix, type DeclaredExtension } from "../utils/extensions.js";

interface ProcSignature {
    proccode: string;
    argumentids: string[];
    types: paramType[];
    warp: string;
}

const typeSpec = { [paramType.BOOLEAN]: "%b", [paramType.STRING]: "%s", [paramType.NUMBER]: "%n" };

const proccodeOf = (proc: IRProc): string => {
    if (proc.proccode === undefined)
        return [proc.name, ...proc.params.map((p) => `${p.name} ${typeSpec[p.type]}`)].join(" ");

    let i = 0;
    return proc.proccode.replace(/%[A-Za-z_][A-Za-z_0-9]*/g, () => typeSpec[(proc.params[i++] as IRParam).type]);
};

const boolLit = (value: string | number | boolean): IRExpr => ({
    kind: "op",
    opcode: "operator_equals",
    inputs: [
        { kind: "lit", value: value ? "true" : "false" },
        { kind: "lit", value: value ? "true" : "" },
    ],
});

/**
 * Wraps a round reporter so it fits a hexagonal slot. Katnip stores a bool as the string
 * Scratch itself reports, so comparing against "true" round-trips the value unchanged.
 */
const boolCast = (expr: IRExpr): IRExpr => ({
    kind: "op",
    opcode: "operator_equals",
    inputs: [expr, { kind: "lit", value: "true" }],
});

const stackItem = (ref: Extract<IRExpr, { kind: "stackref" }>): IRExpr => {
    const list: IRExpr = { kind: "var", name: ref.list };
    const index: IRExpr =
        ref.depth === 0
            ? { kind: "lit", value: "last" }
            : {
                  kind: "op",
                  opcode: "operator_subtract",
                  inputs: [
                      { kind: "op", opcode: "data_lengthoflist", inputs: [list] },
                      { kind: "lit", value: ref.depth },
                  ],
              };
    return { kind: "op", opcode: "data_itemoflist", inputs: [list, index] };
};

const defaultBroadcast = "message1";

// Editor heights in px, measured in https://scratch.mit.edu/discuss/topic/793888/
const blockHeight = 48;
const extensionBlockHeight = 56;
const cBottomHeight = 32;
const cMiddleHeight = 32;
const reporterLayerHeight = 8;
// Measured off a screenshot of the editor; the thread's 48 is too short for the define hat
const defineHatHeight = 80;
const emptyMouthHeight = 24;
const scriptGap = 64;

const cBlocks = new Set([
    "control_if",
    "control_if_else",
    "control_repeat",
    "control_repeat_until",
    "control_while",
    "control_forever",
    "control_for_each",
]);

/** Opcode prefixes Scratch will not load unless the project declares them. */
const extensionIDs = new Set<string>(KNOWN_EXTENSION_IDS);

/** The global procs a target's scripts can reach. Custom blocks are per target, so the rest would be dead weight. */
const reachableProcs = (ir: IRProgram, sprite: IRSprite): IRProc[] => {
    const reached = new Map<string, IRProc>();
    const walk = (node: unknown): void => {
        if (node === null || typeof node !== "object") return;
        const call = node as { kind?: string; proc?: string };
        if (call.kind === "call") {
            const proc = ir.procs.get(call.proc!);
            if (proc && !reached.has(proc.name)) {
                reached.set(proc.name, proc);
                walk(proc.body);
            }
        }
        for (const value of Object.values(node)) walk(value);
    };
    walk(sprite.scripts);
    for (const proc of sprite.procs.values()) walk(proc.body);
    return [...reached.values()];
};

const isCap = (block: Block): boolean => {
    if (block.opcode === "control_forever" || block.opcode === "control_delete_this_clone") return true;
    return block.opcode === "control_stop" && (block.mutation as StopMutation).hasnext === "false";
};

const argPrim = (type: paramType): ShadowPrimitiveType | undefined => {
    if (type === paramType.BOOLEAN) return undefined;
    if (type === paramType.NUMBER) return 4;
    return 10;
};

const stopMutation = (option: IRExpr): StopMutation => {
    if (option.kind !== "lit") throw new KatnipError("Codegen","control_stop needs a literal option");
    return { tagName: "mutation", children: [], hasnext: String(option.value === "other scripts in sprite") };
};

const reporterOpcode = (type: paramType) =>
    type === paramType.BOOLEAN ? "argument_reporter_boolean" : "argument_reporter_string_number";

const isExtension = (opcode: string) => extensionIDs.has(opcode.split("_")[0] as KnownExtension);

/** Blocks from a declared extension are as tall as Scratch's own; `isExtension` only knows the builtins. */
type ExtensionTest = (opcode: string) => boolean;

/** How many reporters deep a block's inputs nest; shadows (menus, typed-in values) don't count. */
function reporterDepth(block: Block, blocks: BlockMap): number {
    let depth = 0;
    for (const [name, input] of Object.entries(block.inputs)) {
        if (name.startsWith("SUBSTACK")) continue;
        // A variable or list is stored inline as [12|13, name, id], but it draws as a reporter
        const inline = input[1];
        if (Array.isArray(inline) && (inline[0] === 12 || inline[0] === 13)) depth = Math.max(depth, 1);
        const child = typeof inline === "string" ? blocks[inline] : undefined;
        if (!child || !isBlock(child) || child.shadow) continue;
        depth = Math.max(depth, 1 + reporterDepth(child, blocks));
    }
    return depth;
}

/** Editor height of a stack, so the next script can be placed below it without overlapping. */
function stackHeight(id: BlockId | null, blocks: BlockMap, isExt: ExtensionTest = isExtension): number {
    let height = 0;
    for (; id; id = (blocks[id] as Block).next) {
        const block = blocks[id] as Block;
        const extension = isExt(block.opcode);
        // The first reporter layer fits in the block (the first two on an extension block)
        const freeLayers = extension ? 2 : 1;
        if (block.opcode === "procedures_definition") height += defineHatHeight;
        else if (extension) height += extensionBlockHeight;
        else height += blockHeight;
        height += reporterLayerHeight * Math.max(0, reporterDepth(block, blocks) - freeLayers);
        if (!cBlocks.has(block.opcode)) continue;
        height += mouthHeight(block.inputs.SUBSTACK, blocks, isExt) + cBottomHeight;
        if (block.opcode === "control_if_else") height += cMiddleHeight + mouthHeight(block.inputs.SUBSTACK2, blocks, isExt);
    }
    return height;
}

function mouthHeight(input: Input | undefined, blocks: BlockMap, isExt: ExtensionTest = isExtension): number {
    if (!input || typeof input[1] !== "string") return emptyMouthHeight;
    return stackHeight(input[1], blocks, isExt);
}

export class SB3Generator {
    private sb3: Sb3Project = minimalProject();
    private IDStore = {
        var: 0,
        list: 0,
        block: 0,
        comment: 0,
        broadcast: 0,
    }

    private varIDs = new Map<string, Uid>();
    private listIDs = new Map<string, Uid>();
    private procSigs = new Map<string, ProcSignature>();
    private broadcastIDs = new Map<string, Uid>();
    private params = new Map<string, paramType>();
    private used = new Set<string>();
    /** Extension prefixes the project declared, and the URL to fetch each from (null: built in). */
    private declared = new Map<string, DeclaredExtension>();
    /** Slots for declared extensions' blocks, which scratchDefs cannot list because they depend on the project. */
    private declaredSlots = new Map<string, Slot[]>();
    private isExtension: ExtensionTest = isExtension;
    private topY = 0;

    generate(ir: IRProgram, assets: AssetTable = new Map()): Sb3Project {
        this.sb3 = minimalProject();
        this.varIDs.clear();
        this.listIDs.clear();
        this.procSigs.clear();
        this.broadcastIDs.clear();
        this.used.clear();
        this.declared = ir.extensions;
        this.isExtension = (opcode) => isExtension(opcode) || this.declared.has(opcodePrefix(opcode));
        for (const ext of this.declared.values())
            for (const [opcode, args] of ext.blocks)
                this.declaredSlots.set(opcode, args.map((arg) => inputSlot(arg.name, arg.numeric ? 4 : 10)));

        const stage = minimalStage();
        this.sb3.targets.push(stage);
        this.declare(stage, ir.variables, ir.lists);

        // Globals stay visible from every sprite; a sprite-local of the same name shadows them.
        const globalVars = new Map(this.varIDs);
        const globalLists = new Map(this.listIDs);

        // Every signature up front, so a call emitted before its definition still resolves.
        for (const sprite of ir.sprites) for (const proc of sprite.procs.values()) this.signature(proc);
        for (const proc of ir.procs.values()) this.signature(proc);

        let idx = 1;
        for (const ir_sprite of ir.sprites) {
            // A `stage {}` block fills in the stage target every project already has.
            const isStage = ir_sprite.name === "stage";
            const target: Target = isStage ? stage : minimalSprite(ir_sprite.name, idx++);
            if (!isStage) this.sb3.targets.push(target);

            this.varIDs = new Map(globalVars);
            this.listIDs = new Map(globalLists);
            this.declare(target, ir_sprite.variables, ir_sprite.lists);
            this.topY = 0;
            target.blocks = this.processBlocks(ir_sprite.scripts, isStage);

            for (const proc of [...reachableProcs(ir, ir_sprite), ...ir_sprite.procs.values()])
                this.emitProc(proc, target.blocks);

            // Keep the default costume when none are declared; a costume-less target will not load.
            if (ir_sprite.costumes.length)
                target.costumes = ir_sprite.costumes.map((c) => this.asset(c, assets) as Costume);
            target.sounds = ir_sprite.sounds.map((s) => this.asset(s, assets) as Sound);
        }

        this.sb3.extensions = [...this.used];
        const urls: Record<string, string> = {};
        for (const id of this.used) {
            const url = this.declared.get(id)?.url;
            if (typeof url === "string") urls[id] = url;
        }
        if (Object.keys(urls).length) this.sb3.extensionURLs = urls;
        return this.sb3;
    }

    /** Scratch computes rotation centers and sample rates on load. A bitmap's resolution it would assume is 2, showing it at half size. */
    private asset(ref: IRAsset, assets: AssetTable): Costume | Sound {
        const resolved = assets.get(ref.path);
        if (!resolved) throw new KatnipError("Codegen", `asset '${ref.path}' was never loaded`);
        const { assetId, md5ext, dataFormat } = resolved;
        const bitmap = (COSTUME_FORMATS as readonly string[]).includes(dataFormat) && dataFormat !== "svg";
        return { name: ref.name, assetId, md5ext, dataFormat, ...(bitmap && { bitmapResolution: 1 }) } as Costume | Sound;
    }

    private generateID(type: keyof typeof this.IDStore): string {
        return `${type}${this.IDStore[type]++}`;
    }

    /** Registers each name on the target and remembers its id, so references can resolve to it. */
    private declare(target: Target, variables: Map<string, Scalar>, lists: Map<string, Scalar[]>): void {
        for (const [name, value] of variables) {
            const id = this.generateID("var");
            // The analyzer only lets a `cloud` declaration carry the ☁ name, and only on the stage
            target.variables[id] = target.isStage && name.startsWith("☁ ") ? [name, value, true] : [name, value];
            this.varIDs.set(name, id);
        }
        for (const [name, contents] of lists) {
            const id = this.generateID("list");
            target.lists[id] = [name, contents];
            this.listIDs.set(name, id);
        }
    }

    private newBlock(opcode: string, blocks: BlockMap, parent: BlockId | null, overrides: Partial<Block> = {}): [BlockId, Block] {
        const id = this.generateID("block");
        // Scratch's own extensions load without being named; a declared one is named in project.json
        // so the VM fetches it. Anything else is a core block (motion_*, data_*, ...), which needs neither.
        const prefix = opcodePrefix(opcode);
        if (extensionIDs.has(prefix) || this.declared.has(prefix)) this.used.add(prefix);

        blocks[id] = {
            opcode,
            next: null,
            parent,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: false,
            ...overrides,
        };
        return [id, blocks[id] as Block];
    }

    private emitProc(proc: IRProc, blocks: BlockMap): void {
        const sig = this.signature(proc);
        this.params = new Map(proc.params.map((p) => [p.name, p.type]));

        const [defID, def] = this.newBlock("procedures_definition", blocks, null, {
            topLevel: true,
            shadow: proc.shadow === true,
            x: 0,
            y: this.topY,
        });
        const [protoID, proto] = this.newBlock("procedures_prototype", blocks, defID, { shadow: true });
        def.inputs.custom_block = [1, protoID];

        proc.params.forEach((param, i) => {
            const [reporterID, reporter] = this.newBlock(reporterOpcode(param.type), blocks, protoID, { shadow: true });
            reporter.fields.VALUE = [param.name, null];
            proto.inputs[sig.argumentids[i]!] = [1, reporterID];
        });

        proto.mutation = {
            tagName: "mutation",
            children: [],
            proccode: sig.proccode,
            argumentids: JSON.stringify(sig.argumentids),
            argumentnames: JSON.stringify(proc.params.map((p) => p.name)),
            argumentdefaults: JSON.stringify(proc.params.map((p) => (p.type === paramType.BOOLEAN ? false : ""))),
            warp: sig.warp,
        };

        def.next = this.emitStack(proc.body, blocks, defID);
        this.topY += stackHeight(defID, blocks, this.isExtension) + scriptGap;
    }

    private signature(proc: IRProc): ProcSignature {
        const cached = this.procSigs.get(proc.name);
        if (cached) return cached;

        const sig: ProcSignature = {
            proccode: proccodeOf(proc),
            argumentids: proc.params.map(() => this.generateID("var")),
            types: proc.params.map((p) => p.type),
            // The sb3 schema rejects anything but "true"/"false".
            warp: String(proc.warp),
        };
        this.procSigs.set(proc.name, sig);
        return sig;
    }

    /** One top-level hat block per script; `applySlots` routes the hat args, `emitStack` the body. */
    private processBlocks(scripts: IRScript[], isStage = false): BlockMap {
        const blocks: BlockMap = {};
        this.params.clear(); // A script has no params, so an argument reporter here is a bug.

        for (const script of scripts) {
            const [id, hat] = this.newBlock(script.hatOpcode, blocks, null, { topLevel: true, x: 0, y: this.topY });
            this.applySlots(hat, id, blocks, script.hatOpcode, script.args);
            // Scratch never fires a sprite-click hat on the stage; `events.onClick()` there means the stage's own
            if (isStage && hat.opcode === "event_whenthisspriteclicked") hat.opcode = "event_whenstageclicked";
            hat.next = this.emitStack(script.body, blocks, id);
            this.topY += stackHeight(id, blocks, this.isExtension) + scriptGap;
        }
        return blocks;
    }

    /** Emits a statement list as a linked stack, returning the first block id (null when empty). */
    private emitStack(stmts: IRStmt[], blocks: BlockMap, parent: BlockId | null): BlockId | null {
        let first: BlockId | null = null;
        let prev: BlockId | null = null;

        for (const stmt of stmts) {
            const id = this.emitStmt(stmt, blocks, prev ?? parent);
            if (prev) (blocks[prev] as Block).next = id;
            else first = id;
            prev = id;
            if (isCap(blocks[id] as Block)) break;
        }
        return first;
    }

    /** Attaches a branch as a SUBSTACK. An empty branch has no input at all, the way sb3 stores it. */
    private substack(block: Block, name: string, body: IRStmt[], blocks: BlockMap, parent: BlockId): void {
        const first = this.emitStack(body, blocks, parent);
        if (first) block.inputs[name] = [2, first];
    }

    /** One IRStmt -> one block. */
    private emitStmt(stmt: IRStmt, blocks: BlockMap, parent: BlockId | null): BlockId {
        switch (stmt.kind) {
            case "raw": {
                const [id, block] = this.newBlock(stmt.opcode, blocks, parent);
                this.applySlots(block, id, blocks, stmt.opcode, stmt.inputs);
                if (stmt.opcode === "control_stop") block.mutation = stopMutation(stmt.inputs[0]!);
                return id;
            }
            case "call": {
                const sig = this.procSigs.get(stmt.proc);
                if (!sig) throw new KatnipError("Codegen",`call to unknown proc '${stmt.proc}'`);

                const [id, block] = this.newBlock("procedures_call", blocks, parent);
                stmt.args.forEach((arg, i) => {
                    block.inputs[sig.argumentids[i]!] = this.input(arg, blocks, id, argPrim(sig.types[i]!));
                });
                block.mutation = {
                    tagName: "mutation",
                    children: [],
                    proccode: sig.proccode,
                    argumentids: JSON.stringify(sig.argumentids),
                    warp: sig.warp,
                };
                return id;
            }
            case "if": {
                let opcode = "control_if";
                if (stmt.else.length > 0) opcode = "control_if_else";

                const [id, block] = this.newBlock(opcode, blocks, parent);
                block.inputs.CONDITION = this.input(stmt.cond, blocks, id);
                this.substack(block, "SUBSTACK", stmt.then, blocks, id);
                this.substack(block, "SUBSTACK2", stmt.else, blocks, id);
                return id;
            }
            case "while": {
                const [id, block] = this.newBlock("control_while", blocks, parent);
                block.inputs.CONDITION = this.input(stmt.cond, blocks, id);
                this.substack(block, "SUBSTACK", stmt.body, blocks, id);
                return id;
            }
            case "repeat": {
                const [id, block] = this.newBlock("control_repeat", blocks, parent);
                block.inputs.TIMES = this.input(stmt.times, blocks, id, 6);
                this.substack(block, "SUBSTACK", stmt.body, blocks, id);
                return id;
            }
            case "for": {
                const [id, block] = this.newBlock("control_for_each", blocks, parent);
                const varID = this.varIDs.get(stmt.iter);
                if (!varID) throw new KatnipError("Codegen",`undeclared variable '${stmt.iter}'`);

                block.fields.VARIABLE = [stmt.iter, varID];
                // The editor serializes this shadow as text, so match it rather than a number.
                block.inputs.VALUE = this.input(stmt.times, blocks, id, 10);
                this.substack(block, "SUBSTACK", stmt.body, blocks, id);
                return id;
            }
            case "forever": {
                const [id, block] = this.newBlock("control_forever", blocks, parent);
                this.substack(block, "SUBSTACK", stmt.body, blocks, id);
                return id;
            }
        }
    }

    /**
     * One IRExpr -> one reporter block.
     * `param` becomes an argument_reporter.
     * `stackref` becomes an item-of-list over the vstack.
     */
    private emitExpr(expr: IRExpr, blocks: BlockMap, parent: BlockId): BlockId {
        switch (expr.kind) {
            case "op": {
                const [id, block] = this.newBlock(expr.opcode, blocks, parent);
                this.applySlots(block, id, blocks, expr.opcode, expr.inputs);
                return id;
            }
            case "param": {
                const type = this.params.get(expr.name);
                if (type === undefined) throw new KatnipError("Codegen",`'${expr.name}' is not a param of the current proc`);
                const [id, block] = this.newBlock(reporterOpcode(type), blocks, parent);
                block.fields.VALUE = [expr.name, null];
                return id;
            }
            case "stackref":
                return this.emitExpr(stackItem(expr), blocks, parent);
            // `input` compresses a var to a [12|13, name, id] primitive, this is the unprocessed form.
            case "var": {
                const { id: varID, list } = this.valueRef(expr.name);
                const [id, block] = this.newBlock(list ? "data_listcontents" : "data_variable", blocks, parent);
                block.fields[list ? "LIST" : "VARIABLE"] = [expr.name, varID];
                return id;
            }
            case "lit":
                throw new KatnipError("Codegen","lit has no block form");
        }
    }

    /** Routes positional IR inputs into the slots opcodeSlots declares for the opcode. */
    private applySlots(block: Block, id: BlockId, blocks: BlockMap, opcode: string, inputs: IRExpr[]): void {
        const slots = this.declaredSlots.get(opcode) ?? opcodeSlots[opcode];
        if (!slots) throw new KatnipError("Codegen",`no slot metadata for '${opcode}'`);
        if (inputs.length !== slots.length)
            throw new KatnipError("Codegen",`${opcode} takes ${slots.length} inputs, got ${inputs.length}`);

        slots.forEach((slot, i) => {
            const expr = inputs[i]!;
            switch (slot.kind) {
                case "input":
                    block.inputs[slot.name] = this.input(expr, blocks, id, slot.prim);
                    break;
                case "field": {
                    if (!slot.ref) {
                        if (expr.kind !== "lit")
                            throw new KatnipError("Codegen",`${opcode}.${slot.name} needs a constant, got ${expr.kind}`);
                        block.fields[slot.name] = [String(expr.value), null];
                        break;
                    }

                    const name = expr.kind === "var" ? expr.name : expr.kind === "lit" ? String(expr.value) : null;
                    if (name === null)
                        throw new KatnipError("Codegen",`${opcode}.${slot.name} needs a ${slot.ref} name, got ${expr.kind}`);

                    let refID;
                    if (slot.ref === "broadcast") refID = this.broadcastID(name);
                    else refID = this.refID(name, slot.ref);

                    if (!refID) throw new KatnipError("Codegen",`undeclared ${slot.ref} '${name}'`);
                    block.fields[slot.name] = [name, refID];
                    break;
                }
                case "menu": {
                    const [menuID, menu] = this.newBlock(slot.menuOpcode, blocks, id, { shadow: true });
                    if (expr.kind === "lit") {
                        menu.fields[slot.menuField] = [String(expr.value), null];
                        block.inputs[slot.name] = [1, menuID];
                    } else {
                        menu.fields[slot.menuField] = [slot.default, null];
                        block.inputs[slot.name] = [3, this.emitExpr(expr, blocks, id), menuID];
                    }
                    break;
                }
                case "broadcast": {
                    if (expr.kind === "lit") {
                        const name = String(expr.value);
                        block.inputs[slot.name] = [1, [11, name, this.broadcastID(name)]];
                        break;
                    }
                    // The shadow under a computed name still has to name a real broadcast.
                    const shadow: Primitive = [11, defaultBroadcast, this.broadcastID(defaultBroadcast)];
                    block.inputs[slot.name] = [3, this.emitExpr(expr, blocks, id), shadow];
                    break;
                }
            }
        });
    }

    /**
     * A name only reaches the other registry through List()/Var(), which the analyzer requires,
     * so the fallback writes the foreign ID on purpose: scratch-vm resolves by ID without a type check.
     */
    private refID(name: string, kind: "variable" | "list"): Uid | undefined {
        if (kind === "list") return this.listIDs.get(name) ?? this.varIDs.get(name);
        return this.varIDs.get(name) ?? this.listIDs.get(name);
    }

    /** A name read as a value. A list read whole is Scratch's list reporter, its items joined by spaces. */
    private valueRef(name: string): { id: Uid; list: boolean } {
        const id = this.varIDs.get(name);
        if (id) return { id, list: false };
        const listID = this.listIDs.get(name);
        if (!listID) throw new KatnipError("Codegen", `undeclared variable '${name}'`);
        return { id: listID, list: true };
    }

    /** Broadcasts are registered on the stage, whichever target uses them. */
    private broadcastID(name: string): Uid {
        const existing = this.broadcastIDs.get(name);
        if (existing) return existing;

        const id = this.generateID("broadcast");
        this.broadcastIDs.set(name, id);
        this.sb3.targets[0]!.broadcasts[id] = name;
        return id;
    }

    /** Wraps an expression as an sb3 input value: [1, prim] for literals, [3, value, shadow] otherwise. */
    private input(expr: IRExpr, blocks: BlockMap, parent: BlockId, prim?: ShadowPrimitiveType): Input {
        // A color shadow must be a valid #rrggbb, unlike every other prim where "" is fine.
        const shadow = prim ? ([prim, prim === 9 ? "#000000" : ""] as Primitive) : null;

        // Bool(x) is only a marker: x goes in raw, unwrapped even in a boolean slot.
        if (expr.kind === "op" && expr.opcode === "katnip_bool") {
            const inner = expr.inputs[0]!;
            if (prim || inner.kind === "lit") return this.input(inner, blocks, parent, prim);
            return [2, this.emitExpr(inner, blocks, parent)];
        }

        // No prim means a boolean slot, which is hexagonal and rejects a round reporter.
        if (!prim && expr.kind !== "lit" && !this.isBoolShaped(expr))
            return this.input(boolCast(expr), blocks, parent);

        switch (expr.kind) {
            case "lit":
                if (!prim) return this.input(boolLit(expr.value), blocks, parent);
                return [1, [prim, String(expr.value)] as Primitive];
            case "var": {
                const { id, list } = this.valueRef(expr.name);
                return [3, [list ? 13 : 12, expr.name, id], shadow];
            }
            case "op":
            case "param":
            case "stackref": {
                const id = this.emitExpr(expr, blocks, parent);
                return shadow ? [3, id, shadow] : [2, id];
            }
        }
    }

    /** Whether an expression already emits a hexagonal block, so a boolean slot takes it as-is. */
    private isBoolShaped(expr: IRExpr): boolean {
        if (expr.kind === "op") return booleanOpcodes.has(expr.opcode);
        if (expr.kind === "param") return this.params.get(expr.name) === paramType.BOOLEAN;
        return false;
    }
}
