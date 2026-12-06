/**
 * @fileoverview Names a package emits under something other than what its source says. A package's procs and
 * broadcasts carry its prefix, and a sprite imported `as` another name is emitted under that name, so the literal
 * names imported code uses for them are rewritten before lowering. Names built at runtime can't be, and aren't.
 */

import { opcodeSlots, type Slot } from "../codegen/scratchDefs.js";
import type { CallExpressionNode, ProcedureDeclarationNode } from "../parser/AST-nodes.js";
import { spritesOf, type ImportedModule } from "../semantic/ModuleLoader.js";
import type { SemanticAnalyzer } from "../semantic/SemanticAnalyzer.js";
import { bindArgs } from "./bindArgs.js";

/** Menus whose value is a sprite's name. */
const SPRITE_MENUS = new Set([
    "control_create_clone_of_menu",
    "motion_goto_menu",
    "motion_glideto_menu",
    "motion_pointtowards_menu",
    "sensing_touchingobjectmenu",
    "sensing_distancetomenu",
    "sensing_of_object_menu",
]);

/** `vec.` for each proc a package declares at its top level. The root project's procs are never prefixed. */
export function packageProcPrefixes(modules: readonly ImportedModule[]): Map<ProcedureDeclarationNode, string> {
    const prefixes = new Map<ProcedureDeclarationNode, string>();
    for (const module of modules) {
        if (!module.package) continue;
        for (const stmt of module.ast.body) if (stmt.type === "ProcedureDeclaration") prefixes.set(stmt, `${module.package.prefix}.`);
    }
    return prefixes;
}

/** Rewrites the broadcast and sprite names imported code passes as literals. Each module is rewritten once. */
export function rewriteEmittedLiterals(analyzer: SemanticAnalyzer): void {
    for (const modules of groupByOwner(analyzer.modules)) {
        const prefix = modules[0]!.package?.prefix;
        const sprites = renamedSprites(modules, analyzer);
        if (prefix === undefined && !sprites.size) continue;

        const rename = (slot: Slot, name: string): string | undefined => {
            if (isBroadcast(slot) && prefix !== undefined) return `${prefix}.${name}`;
            if (slot.kind === "menu" && SPRITE_MENUS.has(slot.menuOpcode)) return sprites.get(name);
            return undefined;
        };
        for (const module of modules) forEachCall(module.ast, (call) => rewriteCall(call, analyzer, rename));
    }
}

/** The files of one package share its broadcasts and sprites; a file outside any package only knows its own sprites. */
function groupByOwner(modules: readonly ImportedModule[]): ImportedModule[][] {
    const groups = new Map<string, ImportedModule[]>();
    for (const module of modules) {
        const key = module.package ? `package:${module.package.prefix}` : `file:${module.sourcePath}`;
        const group = groups.get(key);
        if (group) group.push(module);
        else groups.set(key, [module]);
    }
    return [...groups.values()];
}

/** Source name => emitted name, for the group's sprites that an import renamed. */
function renamedSprites(modules: readonly ImportedModule[], analyzer: SemanticAnalyzer): Map<string, string> {
    const sprites = new Map<string, string>();
    for (const module of modules)
        for (const sprite of spritesOf(module.ast)) {
            const emitted = analyzer.spriteNames.get(sprite);
            if (emitted !== undefined) sprites.set(sprite.scratchName ?? sprite.name, emitted);
        }
    return sprites;
}

/** Only arguments written at the call are rewritten: a default belongs to the stdlib's declaration, shared by every call. */
function rewriteCall(call: CallExpressionNode, analyzer: SemanticAnalyzer, rename: (slot: Slot, name: string) => string | undefined): void {
    const sig = analyzer.callResolutions.get(call);
    const slots = sig?.meta?.opcode ? opcodeSlots[sig.meta.opcode] : undefined;
    if (!sig || !slots) return;

    const written = new Set(call.arguments.map((arg) => (arg.type === "NamedArgument" ? arg.value : arg)));
    bindArgs(call, sig, analyzer.namespaceCalls.has(call)).forEach((arg, i) => {
        const slot = slots[i];
        if (!slot || !written.has(arg) || arg.type !== "Literal" || typeof arg.value !== "string") return;
        const name = rename(slot, arg.value);
        if (name !== undefined) arg.value = name;
    });
}

const isBroadcast = (slot: Slot): boolean => slot.kind === "broadcast" || (slot.kind === "field" && slot.ref === "broadcast");

function forEachCall(node: unknown, visit: (call: CallExpressionNode) => void): void {
    if (!node || typeof node !== "object") return;
    if ((node as { type?: unknown }).type === "CallExpression") visit(node as CallExpressionNode);
    for (const [key, child] of Object.entries(node)) if (key !== "loc") forEachCall(child, visit);
}
