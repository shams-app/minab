/**
 * Two small rules about queries that the checker and the SQL compiler must share:
 *
 *  - the name of a `GROUPBY` key (spec §4.1, D22): `AS name`, else the last field of a plain path;
 *  - when a user `fn` can be inlined into a query (spec §8, D23, C10).
 */
import { AstUtils, type AstNode } from 'langium';
import {
    isCallExpression,
    isCurrentRecord,
    isFilterAccess,
    isFunctionDecl,
    isMemberAccess,
    isModel,
    isNameRef,
    isNamedScope,
    isParentRecord,
    isQuery,
    isSubquery,
    type Expression,
    type FunctionDecl,
    type GroupKey
} from './generated/ast.js';
import { isBuiltinName } from './minab-builtins.js';

/** The name `KEY.<name>` uses for this key, or `undefined` for a computed key with no `AS`. */
export function groupKeyName(key: GroupKey): string | undefined {
    if (key.alias !== undefined) return key.alias;
    return plainPathName(key.expression);
}

function plainPathName(expr: Expression): string | undefined {
    if (isCurrentRecord(expr)) return expr.field;
    if (!isMemberAccess(expr)) return undefined;
    let base: Expression = expr.receiver;
    while (isMemberAccess(base)) base = base.receiver;
    const isPath = (isCurrentRecord(base) && base.field !== undefined) || isNamedScope(base) || isNameRef(base) || isParentRecord(base);
    return isPath ? expr.member : undefined;
}

/** Finds a stored function by name (flows WFC.1). */
export type StoredLookup = (name: string) => FunctionDecl | undefined;

/** The user `fn` a call names, found in the model that holds the call, else among the stored functions. */
export function findUserFunction(node: AstNode, name: string, stored?: StoredLookup): FunctionDecl | undefined {
    if (isBuiltinName(name)) return undefined;
    const model = AstUtils.getContainerOfType(node, isModel);
    return model?.declarations.find((d): d is FunctionDecl => isFunctionDecl(d) && d.name === name) ?? stored?.(name);
}

/** Why a function cannot be inlined, in words for the error message. `undefined` means it can. */
export function inlineBlocker(decl: FunctionDecl, isHostFunction: (name: string) => boolean, stored?: StoredLookup): string | undefined {
    return blockerOf(decl, isHostFunction, [], stored);
}

function blockerOf(decl: FunctionDecl, isHost: (name: string) => boolean, stack: FunctionDecl[], stored?: StoredLookup): string | undefined {
    if (decl.body.length > 0) return 'it has statements';
    if (!decl.tail) return 'it has no result expression';
    if (isQuery(decl.tail)) return 'it contains a query';
    const path = [...stack, decl];
    for (const node of [decl.tail, ...AstUtils.streamAllContents(decl.tail)]) {
        if (isQuery(node) || isSubquery(node)) return 'it contains a query';
        const sigil = recordSigil(node, decl.tail);
        if (sigil) return `it reads ${sigil}, which inside a query would mean the query's row, not the record the function sees`;
        if (!isCallExpression(node) || !isNameRef(node.callee)) continue;
        const name = node.callee.name;
        if (isBuiltinName(name)) continue;
        if (isHost(name)) return `it calls the host function "${name}"`;
        const callee = findUserFunction(node, name, stored);
        if (!callee) continue;
        if (path.includes(callee)) return 'it calls itself (recursion)';
        const inner = blockerOf(callee, isHost, path, stored);
        if (inner) return `it calls "${name}", and ${inner}`;
    }
    return undefined;
}

/**
 * The record sigil a function body reads, if any: `.`, `^` or `#alias`. Inside a query, a copied
 * body would read the query's row there, so its meaning would change (C10). A `.` inside a
 * `[...]` filter of the body is that filter's element, and a `^` inside two filters is the outer
 * filter's element: those stay. A `#alias` always names a scope outside the body.
 */
function recordSigil(node: AstNode, tail: Expression): string | undefined {
    if (isNamedScope(node)) return `"#${node.name}"`;
    if (!isCurrentRecord(node) && !isParentRecord(node)) return undefined;
    let filters = 0;
    for (let child: AstNode = node; child !== tail && child.$container; child = child.$container) {
        const parent = child.$container;
        if (isFilterAccess(parent) && parent.receiver !== child) filters++;
    }
    if (isCurrentRecord(node)) return filters === 0 ? '"."' : undefined;
    return filters <= 1 ? '"^"' : undefined;
}
