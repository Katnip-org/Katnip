import type { CallExpressionNode, ExpressionNode } from "../parser/AST-nodes.js";
import type { Signature } from "../semantic/SymbolTable.js";

/** A call's argument for each of the signature's params, in order: named, else positional, else the param's default. */
export function bindArgs(call: CallExpressionNode, sig: Signature, namespaced: boolean): ExpressionNode[] {
    const named = new Map<string, ExpressionNode>();
    const positional: ExpressionNode[] = [];
    for (const arg of call.arguments) {
        if (arg.type === "NamedArgument") named.set(arg.name, arg.value);
        else positional.push(arg);
    }
    // A method call passes its receiver as `self`; `ns.proc(s, ...)` already passes it positionally
    if (sig.params[0]?.name === "self" && call.object.type === "MemberExpression" && !namespaced)
        positional.unshift(call.object.object);

    return sig.params.map((param, i) => named.get(param.name) ?? positional[i] ?? param.default!);
}
