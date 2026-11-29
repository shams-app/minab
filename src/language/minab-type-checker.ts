/**
 * Type inference/checking (roadmap Phase 4) over the expression grammar:
 * literals, sigil types (`.`/`$`/`^`/`#alias`/`KEY`), function return types
 * (built-in aggregates reduce a collection to a scalar; predicates return
 * `BOOLEAN`), and the scalar/`ref`/`collection` traversal and broadcast
 * rules from spec §3. No-implicit-coercion (spec §5.5) and the §3.4
 * collection-vs-scalar boundary are enforced by `minab-validator.ts`,
 * which calls `inferType` at each scalar-expecting position — this file
 * only answers "what type does this expression have?", the same
 * `{ok:false, reason}` discriminated-union shape `MinabScopeResolver`
 * (Phase 2) already established for "what does this sigil refer to?".
 *
 * Depends on `SchemaProvider` for column/table lookups and
 * `MinabScopeResolver` for the *base table* of a sigil (`.`/`^`/`#alias`) —
 * this is exactly the "one hop" Phase 2 already resolves. Everything past
 * that hop (chained `.field` traversal through `ref`/`collection`
 * columns, which Phase 2 explicitly punted on) is this file's job.
 */

import { AstUtils, type AstNode } from 'langium';
import {
    isBinaryExpression,
    isBlock,
    isBooleanLiteral,
    isCallExpression,
    isCastExpr,
    isCurrentRecord,
    isFieldValue,
    isFilterAccess,
    isFunctionDecl,
    isGroupByClause,
    isGroupKeyRef,
    isGroupRef,
    isIfExpr,
    isIndexRef,
    isJsonObjectLiteral,
    isListLiteral,
    isLoopStatement,
    isMemberAccess,
    isModel,
    isNamedScope,
    isNameRef,
    isNullLiteral,
    isNumberLiteral,
    isParam,
    isParentRecord,
    isQuery,
    isStringLiteral,
    isSubquery,
    isSpecialUserRef,
    isSwitchExpr,
    isTableRef,
    isTupleAccess,
    isTupleLiteral,
    isTypeRef,
    isTypeTestExpression,
    isUnaryExpression,
    isVariableDecl,
    type BinaryExpression,
    type CallExpression,
    type CurrentRecord,
    type Expression,
    type FilterAccess,
    type FunctionDecl,
    type GroupByClause,
    type GroupKeyRef,
    type IfExpr,
    type ListLiteral,
    type MainStatement,
    type MemberAccess,
    type NamedScope,
    type NameRef,
    type NumberLiteral,
    type Query,
    type Subquery,
    type SwitchExpr,
    type TupleAccess,
    type TupleLiteral,
    type Type,
    type TypeRef,
    type TypeTestExpression,
    type UnaryExpression
} from './generated/ast.js';
import { coded, type CodedMessage, type DiagnosticCode, type ParamsArgs } from './diagnostics/codes.js';
import { groupKeyName } from './minab-query-inlining.js';
import { checkBuiltin, getBuiltin, type BuiltinSignature } from './minab-builtins.js';
import { type ScopeResolution, type MinabScopeResolver } from './minab-scope-resolver.js';
import {
    baseTypesEqual,
    comparableTypes,
    formatType,
    isNullable,
    isNumeric,
    isOrderable,
    isTextual,
    isUser,
    isUserSetOperand,
    NULL_TYPE,
    NUMERIC_BASES,
    scalarType,
    tableDisplayName,
    USERGROUP_TYPE,
    USER_LIST_TYPE,
    USER_TABLE,
    userType,
    widenNumeric,
    type LogicalTypeBase,
    type MinabType,
    type ScalarType
} from './minab-types.js';
import type { ResolvedHostFunction } from './host-declarations.js';
import { rootTableOf, type MinabRuleContext, type SchemaProvider } from './schema.js';

/**
 * `origin` is the AST node whose own inference first produced the failure —
 * left `undefined` by every `err(...)` call site and stamped once, by
 * `inferType`'s public wrapper, on the innermost node in a recursive chain.
 * `MinabValidator` uses it to report a failure exactly once, at the node
 * that actually caused it, rather than once per enclosing node that
 * re-infers the same failing subexpression.
 */
export type TypeResult = { ok: true; type: MinabType } | ({ ok: false; origin?: AstNode } & CodedMessage);

function ok(type: MinabType): TypeResult {
    return { ok: true, type };
}

function err<C extends DiagnosticCode>(code: C, ...args: ParamsArgs<C>): TypeResult {
    return { ok: false, ...coded(code, ...args) };
}

/** Passes on a failure that a scope resolver or a built-in check already coded. */
function failWith(failure: CodedMessage): TypeResult {
    return { ok: false, code: failure.code, params: failure.params, reason: failure.reason };
}

/** A single `JSON` value: keys of it can be read (spec §7.3.1). */
function isJsonValue(t: MinabType): boolean {
    return t.kind === 'scalar' && t.base === 'JSON' && !t.array;
}

/** `SUM`, `AVG`, `MIN` and `MAX` of an empty group are `null` in a group expression (spec §4.2.1). */
function emptyGroupType(name: string, type: MinabType): MinabType {
    if (type.kind !== 'scalar' || !['SUM', 'AVG', 'MIN', 'MAX'].includes(name)) return type;
    return scalarType(type.base, { nullable: true, array: type.array, arrayNullable: type.arrayNullable });
}

/** Is the node inside a query with a `GROUPBY`? There an aggregate reads the group. */
function isInGroupedQuery(node: AstNode): boolean {
    return !!AstUtils.getContainerOfType(node, isQuery)?.groupByClause;
}

/**
 * `USER` is a record of the directory, `USER?` a nullable one and `USER[]` a list of them. `USERGROUP` is a set of users,
 * never `null`: a `?` or `[]` after it changes nothing.
 */
export function typeRefToMinabType(t: TypeRef): MinabType {
    if (t.base === 'USER') return t.array ? USER_LIST_TYPE : userType(!!t.nullable);
    if (t.base === 'USERGROUP') return USERGROUP_TYPE;
    return scalarType(t.base as LogicalTypeBase, { nullable: t.nullable, array: t.array, arrayNullable: t.arrayNullable });
}

/** The edit distance of two names (insert, delete, change one letter). Used to suggest a name. */
function distance(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) {
            row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        previous = row;
    }
    return previous[b.length];
}

/** Up to three names close to `name`, nearest first, written as `<sigil><name>` and joined with ", ". Empty when none is close. */
function suggestNames(name: string, candidates: readonly string[], sigil: string): string {
    const limit = Math.max(2, Math.floor(name.length / 3));
    return candidates
        .map(candidate => ({ candidate, d: distance(name.toLowerCase(), candidate.toLowerCase()) }))
        .filter(({ d }) => d <= limit)
        .sort((x, y) => x.d - y.d || x.candidate.localeCompare(y.candidate))
        .slice(0, 3)
        .map(({ candidate }) => `"${sigil}${candidate}"`)
        .join(', ');
}

export function astTypeToMinabType(t: Type): MinabType {
    if (isTypeRef(t)) return typeRefToMinabType(t);
    return { kind: 'tuple', elements: t.elementTypes.map(astTypeToMinabType) };
}

function numberLiteralBase(node: NumberLiteral): 'INTEGER' | 'DECIMAL' {
    const text = node.$cstNode?.text ?? String(node.value);
    return text.includes('.') ? 'DECIMAL' : 'INTEGER';
}

export class MinabTypeChecker {
    constructor(
        private readonly schema: SchemaProvider,
        private readonly scopeResolver: MinabScopeResolver,
        private readonly ruleContext: MinabRuleContext
    ) {
        // A filter's `.` is a row of its receiver: for users and groups the resolver asks this checker what the receiver is.
        scopeResolver.setReceiverTyper(expr => {
            const result = this.inferType(expr);
            return result.ok ? result.type : undefined;
        });
    }

    /**
     * Stamps `origin` on a failure the dispatch didn't already tag — which,
     * since every recursive call in this file goes back through this same
     * public method, happens exactly once: at the innermost node whose own
     * inference first failed. Outer nodes that re-infer that subexpression
     * see the same failure with `origin` already set, and leave it alone.
     */
    inferType(node: Expression): TypeResult {
        const result = this.inferTypeDispatch(node);
        return !result.ok && result.origin === undefined ? { ...result, origin: node } : result;
    }

    private inferTypeDispatch(node: Expression): TypeResult {
        // A document with syntax errors is still validated — Langium runs
        // the `Validator` over whatever AST the parser recovered, which is
        // the whole point in an editor. An incomplete node (`.a >` parses
        // to a `BinaryExpression` with no `right`) therefore arrives here
        // as `undefined`, and the alternative to this guard is a
        // `TypeError` reaching the user as a stack trace. Found by running
        // the Phase 6 CLI over a file with a typo in it.
        if (node === undefined) return err('syntax.incompleteExpression');
        if (isStringLiteral(node)) return ok(scalarType('TEXT'));
        if (isBooleanLiteral(node)) return ok(scalarType('BOOLEAN'));
        if (isNullLiteral(node)) return ok(NULL_TYPE);
        if (isNumberLiteral(node)) return ok(scalarType(numberLiteralBase(node)));
        if (isCurrentRecord(node)) return this.inferCurrentRecord(node);
        if (isParentRecord(node)) return this.inferSigilRecord(this.scopeResolver.resolveParentRecord(node));
        if (isNamedScope(node)) return this.inferNamedScope(node);
        if (isSpecialUserRef(node)) return this.inferSpecialUser(node.name);
        if (isGroupRef(node)) return this.inferGroup(node.name);
        if (isFieldValue(node)) return this.inferFieldValue();
        if (isGroupKeyRef(node)) return this.inferGroupKeyRef(node);
        if (isMemberAccess(node)) return this.inferMemberAccess(node);
        if (isTupleAccess(node)) return this.inferTupleAccess(node);
        if (isFilterAccess(node)) return this.inferFilterAccess(node);
        if (isCallExpression(node)) return this.inferCallExpression(node);
        if (isCastExpr(node)) return ok(typeRefToMinabType(node.targetType));
        if (isTypeTestExpression(node)) return this.inferTypeTest(node);
        if (isBinaryExpression(node)) return this.inferBinaryExpression(node);
        if (isUnaryExpression(node)) return this.inferUnaryExpression(node);
        if (isListLiteral(node)) return this.inferListLiteral(node);
        if (isJsonObjectLiteral(node)) return ok(scalarType('JSON'));
        if (isTupleLiteral(node)) return this.inferTupleLiteral(node);
        if (isSubquery(node)) return this.inferSubquery(node);
        if (isIfExpr(node)) return this.inferIfExpr(node);
        if (isSwitchExpr(node)) return this.inferSwitchExpr(node);
        if (isBlock(node)) return node.tail ? this.inferMainStatement(node.tail) : err('type.blockNoValue');
        if (isIndexRef(node)) return ok(scalarType('INTEGER'));
        if (isNameRef(node)) return this.inferNameRef(node);
        if (isTableRef(node)) {
            const res = this.scopeResolver.resolveTableRef(node);
            return this.inferSigilRecord(res);
        }
        return err('type.cannotInfer', { nodeType: node.$type });
    }

    // ---- sigils --------------------------------------------------------

    private inferSigilRecord(res: ScopeResolution): TypeResult {
        if (!res.found) return failWith(res);
        const tableName = res.scope.tableName ?? this.rootFallbackTable(res.scope.owner);
        if (!tableName) return err('scope.noStaticTable');
        return ok({ kind: 'record', table: tableName });
    }

    /**
     * When a scope level's table is unknown *because it's the implicit
     * root level* (spec §6's "record under validation" — see
     * `MinabScopeResolver.stackAt`'s doc comment), fall back to the
     * host-supplied `ruleContext.recordTable`. Anywhere else an unknown
     * table stays unknown — this is deliberately narrow, not a general
     * "assume `recordTable` whenever we're stuck."
     */
    private rootFallbackTable(owner: AstNode): string | undefined {
        return isModel(owner) ? rootTableOf(this.ruleContext) : undefined;
    }

    /**
     * `#alias` is ambiguous by design (spec §3.3, §4.2): resolved against
     * an actual `FROM`/`JOIN` alias, it names a single joined row (a
     * `record`); resolved by falling through to the schema directly (no
     * alias of this name in scope), it's spec §3.3's "opens the whole
     * Table as a scope" — a `collection`, the same as any other to-many
     * relation. `MinabScopeResolver.resolveNamedScope` doesn't itself
     * distinguish these — but its fallback path sets `owner` to the
     * `NamedScope` node itself (nothing else to point at), which is
     * exactly the discriminator needed here.
     */
    private inferNamedScope(node: NamedScope): TypeResult {
        const res = this.scopeResolver.resolveNamedScope(node);
        if (!res.found) return failWith(res);
        if (!res.scope.tableName) return err('scope.noStaticTable');
        if (res.scope.owner === node) {
            return ok({ kind: 'collection', table: res.scope.tableName });
        }
        return ok({ kind: 'record', table: res.scope.tableName });
    }

    /** `@name`: one of the special users the host declares for this place (P8). */
    private inferSpecialUser(name: string | undefined): TypeResult {
        if (!name) return err('syntax.incompleteExpression');
        const declared = this.ruleContext.specialUsers ?? [];
        const found = declared.find(u => u.name === name);
        if (!found) {
            return err('scope.unknownSpecialUser', {
                name,
                suggestions: suggestNames(
                    name,
                    declared.map(u => u.name),
                    '@'
                )
            });
        }
        return ok(userType(found.type === 'USER?'));
    }

    /**
     * `@@name`: a group of the workspace (P2), a `USERGROUP`. The host gives the group names; without a list the
     * name is not checked here, because the host checks it when it saves.
     */
    private inferGroup(name: string | undefined): TypeResult {
        if (!name) return err('syntax.incompleteExpression');
        const known = this.ruleContext.groupNames;
        if (known && !known.includes(name)) return err('scope.unknownGroup', { name, suggestions: suggestNames(name, known, '@@') });
        return ok(USERGROUP_TYPE);
    }

    private inferCurrentRecord(node: CurrentRecord): TypeResult {
        const base = this.scopeResolver.resolveCurrentRecordBase(node);
        if (!base.found) return failWith(base);
        const tableName = base.scope.tableName ?? this.rootFallbackTable(base.scope.owner);
        if (!node.field) {
            if (!tableName) return err('scope.currentRecordNoTable');
            return ok({ kind: 'record', table: tableName });
        }
        if (!tableName) return err('type.columnNeedsTable', { column: node.field });
        return this.lookupColumn(tableName, node.field);
    }

    private inferFieldValue(): TypeResult {
        if (!this.ruleContext.isFieldRule) return err('rule.fieldValueOutsideFieldRule');
        if (!this.ruleContext.fieldType) return err('rule.fieldTypeMissing');
        return ok(this.ruleContext.fieldType);
    }

    private inferGroupKeyRef(node: GroupKeyRef): TypeResult {
        const res = this.scopeResolver.resolveGroupKeyRef(node);
        if (!res.found) return failWith(res);
        const groupBy = res.scope.owner;
        if (!isGroupByClause(groupBy)) return err('scope.keyWithoutGroupBy');
        if (groupBy.keys.length === 1) return this.inferType(groupBy.keys[0].expression);
        // Several keys: KEY is a record of the keys (D22). Only `KEY.<name>` has a type.
        return err('query.keyNeedsName', { keys: this.groupKeyNames(groupBy) });
    }

    /** `KEY.<name>` when `GROUPBY` has several keys: the type of the key with that name. */
    private inferKeyMember(node: MemberAccess, groupBy: GroupByClause): TypeResult {
        const key = groupBy.keys.find(k => groupKeyName(k) === node.member);
        if (!key) return err('query.keyNeedsName', { keys: this.groupKeyNames(groupBy) });
        return this.inferType(key.expression);
    }

    private groupKeyNames(groupBy: GroupByClause): string {
        return groupBy.keys.flatMap(k => groupKeyName(k) ?? []).join(', ');
    }

    private inferNameRef(node: NameRef): TypeResult {
        const res = this.scopeResolver.resolveNameRef(node);
        if (!res.found) return failWith(res);
        if (res.scope.hostInput) return ok(res.scope.hostInput);
        if (res.scope.tableName) {
            return ok({ kind: 'record', table: res.scope.tableName });
        }
        const owner = res.scope.owner;
        if (isVariableDecl(owner)) return ok(astTypeToMinabType(owner.type));
        if (isParam(owner)) return ok(astTypeToMinabType(owner.type));
        if (isLoopStatement(owner)) {
            if (owner.lowerBound) return ok(scalarType('INTEGER'));
            if (owner.iterable) {
                const iterableType = this.inferType(owner.iterable);
                if (!iterableType.ok) return iterableType;
                return this.elementOfIterable(iterableType.type);
            }
        }
        return err('type.cannotDetermine', { name: node.name });
    }

    private elementOfIterable(t: MinabType): TypeResult {
        if (t.kind === 'collection') return ok({ kind: 'record', table: t.table });
        if (t.kind === 'scalar' && t.array) return ok(scalarType(t.base, { nullable: t.nullable }));
        return err('type.notIterable', { actual: formatType(t) });
    }

    // ---- traversal (spec §3) -------------------------------------------

    private lookupColumn(table: string, field: string): TypeResult {
        const col = this.schema.getColumn(table, field);
        if (!col) return err('scope.unknownColumn', { column: field, table: tableDisplayName(table) });
        switch (col.type.kind) {
            case 'scalar':
                return ok(col.type.type);
            case 'ref':
                // A user column says whether it may be empty (`USER?`); another relation keeps the old reading.
                return ok(col.type.table === USER_TABLE ? userType(col.type.nullable) : { kind: 'record', table: col.type.table });
            case 'collection':
                return ok({ kind: 'collection', table: col.type.table });
        }
    }

    private lookupBroadcastColumn(table: string, field: string): TypeResult {
        const col = this.schema.getColumn(table, field);
        if (!col) return err('scope.unknownColumn', { column: field, table: tableDisplayName(table) });
        switch (col.type.kind) {
            case 'scalar':
                return ok(scalarType(col.type.type.base, { nullable: col.type.type.nullable, array: true }));
            case 'ref':
            case 'collection':
                // Broadcasting a relation field across a collection flattens
                // into a collection of the related table — spec §3.1/§3.4
                // don't give a worked example of this specific case; revisit
                // with a concrete example if one surfaces.
                return ok({ kind: 'collection', table: col.type.table });
        }
    }

    private inferMemberAccess(node: MemberAccess): TypeResult {
        // The policy profile (P12): `resource.tags.<key>` is the tag's text, or `null` when the thing has no such tag.
        const tags = node.receiver;
        if (this.ruleContext.resourceTags && isMemberAccess(tags) && tags.member === 'tags' && isNameRef(tags.receiver) && tags.receiver.name === 'resource') {
            return ok(scalarType('TEXT', { nullable: true }));
        }
        if (isGroupKeyRef(node.receiver)) {
            const res = this.scopeResolver.resolveGroupKeyRef(node.receiver);
            if (res.found && isGroupByClause(res.scope.owner) && res.scope.owner.keys.length > 1) {
                return this.inferKeyMember(node, res.scope.owner);
            }
        }
        const receiver = this.inferType(node.receiver);
        if (!receiver.ok) return receiver;
        const t = receiver.type;
        if (t.kind === 'record') return this.lookupColumn(t.table, node.member);
        if (t.kind === 'collection') return this.lookupBroadcastColumn(t.table, node.member);
        // A key of a `JSON` value (spec §7.3.1): the shape is not known, so the answer is `JSON`, and a missing key is `null`.
        if (isJsonValue(t)) return ok(scalarType('JSON', { nullable: true }));
        return err('type.memberOnNonRecord', { member: node.member, actual: formatType(t) });
    }

    /**
     * `[NUMBER]` is ambiguous in the grammar (spec §12 item 4) between
     * `TupleAccess` and a `FilterAccess` whose filter happens to be an
     * integer literal — Chevrotain resolves it to `TupleAccess`
     * structurally for *any* bare-literal index, regardless of whether the
     * receiver is actually a tuple. So `.orders[2]` (spec §3.5's positional-
     * access-on-a-relational-collection example) parses as `TupleAccess`,
     * not `FilterAccess` — this method has to cover both the real tuple
     * case and §3.5's array/JSON/collection cases. Only a *non-literal*
     * index (`.tags[i]`) actually reaches `inferFilterAccess` instead.
     */
    private inferTupleAccess(node: TupleAccess): TypeResult {
        const receiver = this.inferType(node.receiver);
        if (!receiver.ok) return receiver;
        const t = receiver.type;
        if (t.kind === 'tuple') {
            const idx = node.index;
            if (idx < 0 || idx >= t.elements.length) {
                return err('type.tupleIndexOutOfBounds', { index: idx, count: t.elements.length });
            }
            return ok(t.elements[idx]);
        }
        if (t.kind === 'scalar' && t.base === 'JSON' && !t.array) {
            return ok(scalarType('JSON', { nullable: true }));
        }
        if (t.kind === 'scalar' && t.array) {
            return ok(scalarType(t.base, { nullable: t.nullable }));
        }
        if (t.kind === 'collection') {
            return err('type.positionalIndexOnCollection');
        }
        return err('type.indexOnNonTuple', { index: node.index, actual: formatType(t) });
    }

    private inferFilterAccess(node: FilterAccess): TypeResult {
        const receiver = this.inferType(node.receiver);
        if (!receiver.ok) return receiver;
        const filter = this.inferType(node.filter);
        if (!filter.ok) return filter;

        // A JSON value's shape isn't known statically (spec §3.5/§7.3) —
        // both filtering and positional indexing are always legal on one,
        // and the result is likewise an unshaped JSON value.
        if (receiver.type.kind === 'scalar' && receiver.type.base === 'JSON' && !receiver.type.array) {
            if (this.isBoolean(filter.type)) return ok(receiver.type);
            if (isNumeric(filter.type) && filter.type.kind === 'scalar' && filter.type.base === 'INTEGER') {
                return ok(scalarType('JSON', { nullable: true }));
            }
            // A text in `[ ]` is a key (spec §7.3.1): `.attachment["name"]`.
            if (filter.type.kind === 'scalar' && !filter.type.array && (filter.type.base === 'TEXT' || filter.type.base === 'CITEXT')) {
                return ok(scalarType('JSON', { nullable: true }));
            }
            return err('type.invalidFilter');
        }

        if (this.isBoolean(filter.type)) {
            if (receiver.type.kind === 'collection' || (receiver.type.kind === 'scalar' && receiver.type.array)) {
                return ok(receiver.type);
            }
            return err('type.filterOnNonCollection', { actual: formatType(receiver.type) });
        }
        if (filter.type.kind === 'scalar' && filter.type.base === 'INTEGER' && !filter.type.array) {
            if (receiver.type.kind === 'collection') {
                return err('type.positionalIndexOnCollection');
            }
            if (receiver.type.kind === 'scalar' && receiver.type.array) {
                return ok(scalarType(receiver.type.base, { nullable: receiver.type.nullable }));
            }
            return err('type.indexOnNonArray', { actual: formatType(receiver.type) });
        }
        return err('type.invalidFilter');
    }

    // ---- functions (spec §5.3, §8) --------------------------------------

    /** A `fn` of the program, else a stored function (flows WFC.1). */
    private findFunctionDecl(node: AstNode, name: string): FunctionDecl | undefined {
        const model = AstUtils.getContainerOfType(node, isModel);
        return model?.declarations.find((d): d is FunctionDecl => isFunctionDecl(d) && d.name === name) ?? this.schema.getStoredFunction(name);
    }

    /** The unit of a date function must be a text literal from the list for the argument types (D21). */
    private checkDateUnit(node: CallExpression, builtin: BuiltinSignature, argTypes: MinabType[]): TypeResult | undefined {
        if (builtin.unitAt === undefined || !builtin.unitsFor) return undefined;
        const allowed = builtin.unitsFor(argTypes);
        const arg = node.args[builtin.unitAt];
        if (isStringLiteral(arg) && allowed.includes(arg.value)) return undefined;
        const shown = isStringLiteral(arg) ? JSON.stringify(arg.value) : 'that is not a text literal';
        return err('call.unknownDateUnit', { name: builtin.name, unit: shown, allowed: allowed.map(u => JSON.stringify(u)).join(', ') });
    }

    private inferCallExpression(node: CallExpression): TypeResult {
        if (!isNameRef(node.callee)) {
            return err('call.calleeNotName');
        }
        const name = node.callee.name;
        const builtin = getBuiltin(name);
        if (!builtin) {
            const host = this.schema.getHostFunction(name);
            return host ? this.inferHostCall(node, host) : this.inferUserCall(node, name);
        }
        const argTypes: MinabType[] = [];
        for (const arg of node.args) {
            const argType = this.inferType(arg);
            if (!argType.ok) return argType;
            argTypes.push(argType.type);
        }
        // `COUNT` of a `JSON` value counts the elements of a `JSON` array (spec §5.3.1). In a grouped query it stays the group's count.
        if (builtin.name === 'COUNT' && argTypes.length === 1 && isJsonValue(argTypes[0]) && !isInGroupedQuery(node) && !this.ruleContext.groupTable) {
            return ok(scalarType('INTEGER'));
        }
        const result = checkBuiltin(builtin, argTypes);
        if (result.ok) return this.checkDateUnit(node, builtin, argTypes) ?? ok(result.type);
        // In a grouped query an aggregate reads the group: `SUM(.total)` has one value per row.
        const promoted = builtin.kind === 'scalar' || argTypes.length !== 1 ? undefined : this.promoteForGroupedAggregate(node, argTypes[0]);
        if (promoted) {
            const retried = checkBuiltin(builtin, [promoted]);
            if (retried.ok) return ok(this.ruleContext.groupTable ? emptyGroupType(builtin.name, retried.type) : retried.type);
        }
        return failWith(result);
    }

    /** A call to a function the host declared (D27). Same rules as a user `fn`. */
    private inferHostCall(node: CallExpression, host: ResolvedHostFunction): TypeResult {
        const name = host.name;
        if (node.args.length !== host.params.length) {
            return err('call.userArity', { name, expected: host.params.length, actual: node.args.length });
        }
        for (let i = 0; i < node.args.length; i++) {
            const argType = this.inferType(node.args[i]);
            if (!argType.ok) return argType;
            const paramType = host.params[i].type;
            if (argType.type.kind !== 'null' && !baseTypesEqual(argType.type, paramType)) {
                return err('call.argumentType', { name, position: i + 1, expected: formatType(paramType), actual: formatType(argType.type) });
            }
        }
        return ok(host.returns);
    }

    /** A call whose name is not a built-in or a host function: it must be a declared `fn` (D10). */
    private inferUserCall(node: CallExpression, name: string): TypeResult {
        const decl = this.findFunctionDecl(node, name);
        if (!decl) return err('call.unknownFunction', { name });
        if (node.args.length !== decl.params.length) {
            return err('call.userArity', { name, expected: decl.params.length, actual: node.args.length });
        }
        for (let i = 0; i < node.args.length; i++) {
            const argType = this.inferType(node.args[i]);
            if (!argType.ok) return argType;
            const paramType = astTypeToMinabType(decl.params[i].type);
            if (argType.type.kind !== 'null' && !baseTypesEqual(argType.type, paramType)) {
                return err('call.argumentType', { name, position: i + 1, expected: formatType(paramType), actual: formatType(argType.type) });
            }
        }
        return ok(astTypeToMinabType(decl.returnType));
    }

    /**
     * Spec §4.1 point 4: "Inside and after [GROUPBY], `.` refers to a row
     * within the current group (so aggregate functions like `SUM(.total)`
     * still work)." A bare per-row expression like `.total` isn't
     * statically a collection the way `.orders.total` is (§3.4) — it's
     * only collection-shaped *because* it's the direct argument to an
     * aggregate inside a grouped query. Promote it (scalar → scalar[],
     * record → collection) only as a fallback, so an already-legitimate
     * collection argument (`SUM(.orders.total)`) isn't double-wrapped.
     */
    private promoteForGroupedAggregate(node: AstNode, t: MinabType): MinabType | undefined {
        const query = AstUtils.getContainerOfType(node, isQuery);
        // In a group expression there is no query: the rows of the group are the rows of `groupTable`.
        if (!query?.groupByClause && !this.ruleContext.groupTable) return undefined;
        if (t.kind === 'scalar' && !t.array) return scalarType(t.base, { nullable: t.nullable, array: true });
        if (t.kind === 'record') return { kind: 'collection', table: t.table };
        return undefined;
    }

    // ---- queries used as values (spec §5.4, §7.1) -----------------------

    /**
     * A query used as a value infers as its single `SELECT` column's own
     * (scalar) type — matching every worked example in the spec (`let
     * base: DECIMAL = (FROM Order WHERE .id == orderId SELECT .total)`,
     * §8.2; `let top_customer_id: UUID = (...)`, §7.1), none of which
     * carry any marker distinguishing "this yields one row" from "this
     * yields many." Real SQL resolves the same ambiguity by context, not
     * by inspecting the subquery itself: a *scalar* context (an
     * initializer, a comparison operand) takes the single column's type
     * directly; a *set* context (`IN (subquery)`) is handled separately by
     * `inferIn`, which reads the same single column but doesn't reduce it
     * to one value. There's no `LIMIT`-based heuristic here — a query
     * that's genuinely multi-row and used where a scalar is required is a
     * *runtime* concern (too many rows), the same way an unsatisfiable
     * `CAST` is (spec §5.5), not something this static check can catch.
     */
    private inferQueryShape(query: Query): TypeResult {
        if (!query.selectClause || query.selectClause.all || query.selectClause.items.length !== 1) {
            return err('query.singleColumnRequired');
        }
        return this.inferType(query.selectClause.items[0].expression);
    }

    private inferSubquery(node: Subquery): TypeResult {
        return this.inferQueryShape(node.query);
    }

    private inferMainStatement(stmt: MainStatement): TypeResult {
        if (isQuery(stmt)) return this.inferQueryShape(stmt);
        return this.inferType(stmt);
    }

    // ---- operators (spec §5.5, §7.7) ------------------------------------

    private isBoolean(t: MinabType): boolean {
        return t.kind === 'scalar' && t.base === 'BOOLEAN' && !t.array;
    }

    private inferBinaryExpression(node: BinaryExpression): TypeResult {
        switch (node.operator) {
            case 'AND':
            case 'OR':
                return this.inferLogical(node);
            case '+':
            case '-':
            case '*':
            case '/':
            case '%':
            case '\\':
                return this.inferArithmetic(node);
            case '&':
            case '|':
                return this.inferSetOperator(node);
            case '==':
            case '!=':
                return this.inferEquality(node);
            case '<':
            case '<=':
            case '>':
            case '>=':
                return this.inferOrdering(node);
            case 'IN':
                return this.inferIn(node);
            case 'LIKE':
                return this.inferLike(node);
            default:
                return err('type.unsupportedOperator', { operator: node.operator });
        }
    }

    private inferLogical(node: BinaryExpression): TypeResult {
        const left = this.inferType(node.left);
        if (!left.ok) return left;
        const right = this.inferType(node.right);
        if (!right.ok) return right;
        if (!this.isBoolean(left.type) || !this.isBoolean(right.type)) {
            return err('type.logicalNeedsBoolean', { operator: node.operator, left: formatType(left.type), right: formatType(right.type) });
        }
        return ok(scalarType('BOOLEAN'));
    }

    private inferArithmetic(node: BinaryExpression): TypeResult {
        const left = this.inferType(node.left);
        if (!left.ok) return left;
        const right = this.inferType(node.right);
        if (!right.ok) return right;

        // `+` and `-` on users and groups are set operators (P3); the operand types decide, as they do for a text `+`.
        if ((node.operator === '+' || node.operator === '-') && (this.involvesUsers(left.type) || this.involvesUsers(right.type))) {
            return this.setOperatorResult(node, left.type, right.type);
        }

        if (node.operator === '+' && isTextual(left.type) && isTextual(right.type)) {
            return ok(scalarType('TEXT', { nullable: left.type.nullable || right.type.nullable }));
        }
        if (node.operator === '+' && (left.type.kind === 'null' || right.type.kind === 'null')) {
            const other = left.type.kind === 'null' ? right.type : left.type;
            if (isTextual(other)) return ok(scalarType('TEXT', { nullable: true }));
        }

        if (!isNumeric(left.type) || !isNumeric(right.type)) {
            return err('type.arithmeticNeedsNumeric', { operator: node.operator, left: formatType(left.type), right: formatType(right.type) });
        }
        // `/` always gives a DECIMAL, even for two INTEGERs. `\` always gives an INTEGER, even for DECIMALs (D14).
        const nullable = (left.type as ScalarType).nullable || (right.type as ScalarType).nullable;
        if (node.operator === '\\') return ok(scalarType('INTEGER', { nullable: nullable || !!this.ruleContext.groupTable }));
        const base = node.operator === '/' ? 'DECIMAL' : widenNumeric((left.type as ScalarType).base, (right.type as ScalarType).base);
        // In a group expression a division by zero gives `null` (spec §4.2.1), so `/`, `%` and `\` may be null.
        const divides = node.operator === '/' || node.operator === '%' || node.operator === '\\';
        return ok(scalarType(base, { nullable: nullable || (divides && !!this.ruleContext.groupTable) }));
    }

    /** A `USER`, a `USER?`, a `USERGROUP` or a `USER[]`: a type that takes part in the set rules. */
    private involvesUsers(t: MinabType): boolean {
        return isUserSetOperand(t) || (t.kind === 'collection' && t.table === USER_TABLE);
    }

    /** `&` and `|` (and `+`, `-` over users): both operands are users or groups, and the result is a `USERGROUP` (P3). */
    private setOperatorResult(node: BinaryExpression, left: MinabType, right: MinabType): TypeResult {
        if (!isUserSetOperand(left) || !isUserSetOperand(right)) {
            return err('type.setOperandType', { operator: String(node.operator), left: formatType(left), right: formatType(right) });
        }
        return ok(USERGROUP_TYPE);
    }

    private inferSetOperator(node: BinaryExpression): TypeResult {
        const left = this.inferType(node.left);
        if (!left.ok) return left;
        const right = this.inferType(node.right);
        if (!right.ok) return right;
        return this.setOperatorResult(node, left.type, right.type);
    }

    private inferEquality(node: BinaryExpression): TypeResult {
        const left = this.inferType(node.left);
        if (!left.ok) return left;
        const right = this.inferType(node.right);
        if (!right.ok) return right;
        if (left.type.kind === 'null' || right.type.kind === 'null') return ok(scalarType('BOOLEAN'));
        // A `USER` is compared only with a `USER` (P1).
        if ((isUser(left.type) && !isUser(right.type)) || (isUser(right.type) && !isUser(left.type))) {
            return err('type.userComparedToText', { operator: node.operator, left: formatType(left.type), right: formatType(right.type) });
        }
        const relation = this.relationAgainstKey(node, left.type, right.type);
        if (relation) return relation;
        if (!comparableTypes(left.type, right.type)) {
            return err('type.implicitCoercion', { operator: node.operator, left: formatType(left.type), right: formatType(right.type) });
        }
        return ok(scalarType('BOOLEAN'));
    }

    /**
     * A relation is not compared with a key (D25, long form only). `ref` against a scalar is an
     * error that names the long form: compare `.customer.id`, not `.customer`. A relation against
     * another relation of the same table (an identity test) stays allowed.
     */
    private relationAgainstKey(node: BinaryExpression, left: MinabType, right: MinabType): TypeResult | undefined {
        const [relation, operandNode] =
            left.kind === 'record' && right.kind === 'scalar'
                ? [left, node.left]
                : right.kind === 'record' && left.kind === 'scalar'
                  ? [right, node.right]
                  : [];
        if (!relation || !operandNode) return undefined;
        const operand = operandNode.$cstNode?.text.trim() ?? 'the relation';
        const key = this.schema.getTable(relation.table)?.primaryKey ?? 'id';
        return err('type.relationComparedToKey', { operator: node.operator, operand: `\`${operand}\``, key: `\`${operand}.${key}\`` });
    }

    private inferOrdering(node: BinaryExpression): TypeResult {
        const left = this.inferType(node.left);
        if (!left.ok) return left;
        const right = this.inferType(node.right);
        if (!right.ok) return right;
        if (left.type.kind === 'null' || right.type.kind === 'null') {
            return err('null.orderingWithNull', { operator: node.operator });
        }
        if (!isOrderable(left.type) || !isOrderable(right.type)) {
            return err('type.orderingNeedsOrderable', { operator: node.operator, left: formatType(left.type), right: formatType(right.type) });
        }
        if (!comparableTypes(left.type, right.type)) {
            return err('type.implicitCoercion', { operator: node.operator, left: formatType(left.type), right: formatType(right.type) });
        }
        return ok(scalarType('BOOLEAN'));
    }

    private arrayOrCollectionElement(t: MinabType): MinabType | undefined {
        if (t.kind === 'scalar' && t.array) return scalarType(t.base, { nullable: t.nullable });
        if (t.kind === 'collection') return { kind: 'record', table: t.table };
        return undefined;
    }

    private inferIn(node: BinaryExpression): TypeResult {
        const left = this.inferType(node.left);
        if (!left.ok) return left;

        // `IN (subquery)` (spec §5.4) — unlike every other consumer of a
        // query-as-value, this is a *set* context: compare against the
        // subquery's single SELECT column directly, without reducing it
        // to one row the way `inferQueryShape`'s ordinary (scalar) result
        // would (see its doc comment for why there's no static way to
        // tell "one row" from "many" other than the consuming context).
        if (isSubquery(node.right)) {
            const q = node.right.query;
            if (!q.selectClause || q.selectClause.all || q.selectClause.items.length !== 1) {
                return err('query.inSingleColumnRequired');
            }
            const itemType = this.inferType(q.selectClause.items[0].expression);
            if (!itemType.ok) return itemType;
            if (left.type.kind !== 'null' && itemType.type.kind !== 'null' && !comparableTypes(left.type, itemType.type)) {
                return err('type.inSubqueryMismatch', { left: formatType(left.type), right: formatType(itemType.type) });
            }
            return ok(scalarType('BOOLEAN'));
        }

        const right = this.inferType(node.right);
        if (!right.ok) return right;
        // A set of users, or one user, on the right needs a `USER` on the left (P9). A `USER` or `USER?` is a set of one, or of none.
        if (this.involvesUsers(right.type)) {
            if (left.type.kind !== 'null' && !isUser(left.type)) return err('type.inNeedsUser', { actual: formatType(left.type) });
            return ok(scalarType('BOOLEAN'));
        }
        const rightElement = this.arrayOrCollectionElement(right.type);
        if (!rightElement) {
            return err('type.inNeedsCollection', { actual: formatType(right.type) });
        }
        if (isUser(left.type) && !isUser(rightElement)) {
            return err('type.userComparedToText', { operator: 'IN', left: formatType(left.type), right: formatType(rightElement) });
        }
        const relation = this.relationAgainstKey(node, left.type, rightElement);
        if (relation) return relation;
        if (left.type.kind !== 'null' && rightElement.kind !== 'null' && !comparableTypes(left.type, rightElement)) {
            return err('type.inCollectionMismatch', { left: formatType(left.type), right: formatType(rightElement) });
        }
        return ok(scalarType('BOOLEAN'));
    }

    private inferLike(node: BinaryExpression): TypeResult {
        const left = this.inferType(node.left);
        if (!left.ok) return left;
        const right = this.inferType(node.right);
        if (!right.ok) return right;
        if (left.type.kind === 'null' || right.type.kind === 'null') {
            return err('null.likeWithNull');
        }
        if (!isTextual(left.type) || !isTextual(right.type)) {
            return err('type.likeNeedsText', { left: formatType(left.type), right: formatType(right.type) });
        }
        return ok(scalarType('BOOLEAN'));
    }

    /**
     * `x is array` (and `object`, `string`, `number`, `boolean`) tests the kind of a `JSON` value (D47).
     * On an operand of another known type it is an error: the answer is known before the run.
     * `is null` works on every type. An operand whose type cannot be inferred keeps the run-time
     * test; its own failure is reported where it starts.
     */
    private inferTypeTest(node: TypeTestExpression): TypeResult {
        if (isNullLiteral(node.test)) return ok(scalarType('BOOLEAN'));
        const operand = this.inferType(node.value);
        if (operand.ok) {
            const t = operand.type;
            const isJson = t.kind === 'null' || (t.kind === 'scalar' && !t.array && t.base === 'JSON');
            if (!isJson) {
                return err('type.kindTestNeedsJson', {
                    operator: node.operator,
                    kind: node.test.$cstNode?.text ?? node.test.$type,
                    operand: node.value.$cstNode?.text ?? 'the value',
                    actual: formatType(t)
                });
            }
        }
        return ok(scalarType('BOOLEAN'));
    }

    private inferUnaryExpression(node: UnaryExpression): TypeResult {
        const operand = this.inferType(node.operand);
        if (!operand.ok) return operand;
        if (node.negated) {
            if (!this.isBoolean(operand.type)) return err('type.notNeedsBoolean', { actual: formatType(operand.type) });
            return ok(scalarType('BOOLEAN'));
        }
        if (node.operator === '!') {
            // The complement of a set of users (P3): everyone except the operand. A `BOOLEAN` keeps `NOT`.
            if (!isUserSetOperand(operand.type)) return err('type.complementNeedsUsers', { actual: formatType(operand.type) });
            return ok(USERGROUP_TYPE);
        }
        if (!isNumeric(operand.type)) return err('type.unaryNeedsNumeric', { operator: String(node.operator), actual: formatType(operand.type) });
        return ok(operand.type);
    }

    // ---- literals that need element-unification -------------------------

    private inferListLiteral(node: ListLiteral): TypeResult {
        if (node.items.length === 0) {
            return ok(scalarType('JSON', { array: true }));
        }
        let base: LogicalTypeBase | undefined;
        let nullable = false;
        for (const item of node.items) {
            const itemType = this.inferType(item);
            if (!itemType.ok) return itemType;
            if (itemType.type.kind === 'null') {
                nullable = true;
                continue;
            }
            if (itemType.type.kind !== 'scalar' || itemType.type.array) {
                return err('type.listElementNotScalar', { actual: formatType(itemType.type) });
            }
            if (itemType.type.nullable) nullable = true;
            if (base === undefined) {
                base = itemType.type.base;
            } else if (base !== itemType.type.base) {
                if (NUMERIC_BASES.has(base) && NUMERIC_BASES.has(itemType.type.base)) {
                    base = widenNumeric(base, itemType.type.base);
                } else {
                    return err('type.listElementsMixed', { first: base, second: itemType.type.base });
                }
            }
        }
        if (base === undefined) return ok(scalarType('JSON', { array: true, nullable: true }));
        return ok(scalarType(base, { nullable, array: true }));
    }

    private inferTupleLiteral(node: TupleLiteral): TypeResult {
        const elements: MinabType[] = [];
        for (const item of node.items) {
            const t = this.inferType(item);
            if (!t.ok) return t;
            elements.push(t.type);
        }
        return ok({ kind: 'tuple', elements });
    }

    // ---- if/switch (spec §9.1, §9.2) -------------------------------------

    /** The type, made nullable as a whole: an array becomes a nullable array, not an array of nullable items. */
    private makeNullable(t: MinabType): MinabType {
        if (t.kind !== 'scalar') return t;
        return t.array ? { ...t, arrayNullable: true } : { ...t, nullable: true };
    }

    /**
     * The type of an `if` or a `switch` whose branches agree (`baseTypesEqual`): it may be `null`
     * when any branch may be `null`, and `INTEGER` with `DECIMAL` is `DECIMAL` (spec §7.2, as in
     * arithmetic and `COALESCE`). So the type always describes the value a run gives.
     */
    private joinBranches(a: MinabType, b: MinabType): MinabType {
        if (a.kind === 'null') return this.makeNullable(b);
        if (b.kind === 'null') return this.makeNullable(a);
        const numeric = a.kind === 'scalar' && b.kind === 'scalar' && NUMERIC_BASES.has(a.base) && NUMERIC_BASES.has(b.base);
        const joined: MinabType = numeric ? { ...a, base: widenNumeric(a.base, b.base) } : a;
        return isNullable(b) && !isNullable(joined) ? this.makeNullable(joined) : joined;
    }

    private inferIfExpr(node: IfExpr): TypeResult {
        const thenType = this.inferType(node.thenBranch);
        if (!thenType.ok) return thenType;
        if (!node.elseBranch && !node.elseIf) {
            return ok(this.makeNullable(thenType.type));
        }
        const elseNode = node.elseBranch ?? node.elseIf!;
        const elseType = this.inferType(elseNode);
        if (!elseType.ok) return elseType;
        if (!baseTypesEqual(thenType.type, elseType.type)) {
            return err('type.ifBranchesDiffer', { then: formatType(thenType.type), else: formatType(elseType.type) });
        }
        return ok(this.joinBranches(thenType.type, elseType.type));
    }

    private inferSwitchExpr(node: SwitchExpr): TypeResult {
        const defaultType = this.inferType(node.defaultResult);
        if (!defaultType.ok) return defaultType;
        let result = defaultType.type;
        for (const c of node.cases) {
            const caseType = this.inferType(c.result);
            if (!caseType.ok) return caseType;
            if (!baseTypesEqual(result, caseType.type)) {
                return err('type.switchArmsDiffer', { first: formatType(result), second: formatType(caseType.type) });
            }
            result = this.joinBranches(result, caseType.type);
        }
        return ok(result);
    }
}
