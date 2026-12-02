/**
 * SQL compilation (roadmap Phase 5, ADR 0001) — the relational half of the
 * hybrid execution strategy.
 *
 * Compiles the parts of Minab that *are* relational algebra: a `Query`
 * pipeline (spec §4), an ad-hoc `#Table` scope (§3.3), a relation
 * traversal (§3.1), and the built-in aggregates/predicates over either
 * (§5.3.1), plus `if`/`switch` (as `CASE`), `is`/`isnot` and JSON literals.
 * Everything else — user functions, loops, tuples, statements in a block — is
 * deliberately *not* compiled here; it belongs to `MinabInterpreter`, and
 * this compiler answers `{ok:false, reason}` for it rather than inventing
 * a SQL encoding. That refusal is load-bearing: it's how the interpreter
 * knows to evaluate a node itself and push down only its relational parts.
 *
 * Two rules from the spec drive most of the non-obvious codegen here:
 *
 *  - **Null-safe equality (§7.7).** A user-written `==`/`!=` compiles to
 *    `IS NOT DISTINCT FROM`/`IS DISTINCT FROM`, never `=`/`<>`, because
 *    Minab's equality is total (`null == null` is `true`) where SQL's is
 *    three-valued. Join predicates the *compiler itself* synthesizes are
 *    the opposite case and use plain `=` — see `refSubquery`.
 *  - **Null propagation through a `ref` (§7.7 rule 1).** `.customer.name`
 *    compiles to a correlated scalar subquery rather than a join, so a
 *    null FK yields `NULL` instead of dropping the row the way an inner
 *    join would.
 *
 * Errors are thrown internally as `CompileError` and converted to the
 * `{ok, reason}` union at the public entry points — same discriminated
 * union the rest of the codebase uses, without threading a Result type
 * through every recursive call.
 */

import {
    isBinaryExpression,
    isBlock,
    isBooleanLiteral,
    isCallExpression,
    isCastExpr,
    isCurrentRecord,
    isFieldValue,
    isFilterAccess,
    isExpression,
    isGroupKeyRef,
    isGroupRef,
    isIfExpr,
    isInsertStatement,
    isJsonObjectLiteral,
    isListLiteral,
    isMemberAccess,
    isNamedScope,
    isNameRef,
    isNullLiteral,
    isNumberLiteral,
    isParentRecord,
    isQuery,
    isStringLiteral,
    isSpecialUserRef,
    isSubquery,
    isSwitchExpr,
    isTableRef,
    isTupleAccess,
    isTypeTestExpression,
    isUnaryExpression,
    type AssignmentStatement,
    type BinaryExpression,
    type CallExpression,
    type CastExpr,
    type CurrentRecord,
    type FunctionDecl,
    type GroupKey,
    type DeleteStatement,
    type Expression,
    type IfExpr,
    type InsertStatement,
    type JsonObjectLiteral,
    type ListLiteral,
    type NameRef,
    type NumberLiteral,
    type Query,
    type SetAssignment,
    type SwitchExpr,
    type TypeRef,
    type TypeTestExpression,
    type UnaryExpression,
    type UpdateStatement
} from './generated/ast.js';
import { coded, type DiagnosticCode, type DiagnosticParams, type ParamsArgs } from './diagnostics/codes.js';
import { BuiltinError, getBuiltin, isBuiltinName, type BuiltinClock, type BuiltinSignature, type SqlArg, type SqlClock } from './minab-builtins.js';
import type { SqlQuery } from './minab-executor.js';
import { findUserFunction, groupKeyName, inlineBlocker } from './minab-query-inlining.js';
import { jsonNumber, sqlParameter } from './values.js';
import { isDirectoryTable, NUMERIC_BASES, USER_TABLE, type LogicalTypeBase } from './minab-types.js';
import type { MinabTypeChecker } from './minab-type-checker.js';
import type { MinabColumnSchema, SchemaProvider } from './schema.js';
import type { MinabScopeResolver } from './minab-scope-resolver.js';
import { AstUtils, type AstNode } from 'langium';
import Big from 'big.js';

export type WriteStatementNode = InsertStatement | UpdateStatement | DeleteStatement;

/**
 * A refusal has an English `reason` and a stable code from the registry. A refusal with no
 * specific code is `compile.notSql`, and `params.reason` repeats the reason.
 */
export type SqlResult =
    | { ok: true; query: SqlQuery }
    | {
          ok: false;
          reason: string;
          code: DiagnosticCode;
          params: DiagnosticParams;
      };

/** A row held outside the statement being compiled: its identity (all SQL can compare against — see spec §6.1's `. != ^`) plus the table it belongs to, so its relations can still be followed. */
export interface OuterRecord {
    table?: string;
    key: unknown;
    /**
     * What the record in hand says about one of its columns, by schema column name: its value (`null` included),
     * or `undefined` when the record does not carry the column. A read through a link (`.customer.vip`) uses the
     * link's key column from here, so a new or edited record is followed by the key it holds, not by the stored row.
     */
    held?(column: string): unknown;
}

/**
 * How the compiler asks its caller for anything it can't express in SQL
 * itself. `MinabInterpreter` implements this with its own runtime scope
 * stack: an escaping `^`/`^.field`/`$`/variable is evaluated in memory and
 * bound as a query parameter, which is exactly how a correlated check
 * inside an interpreted validation rule stays one indexed lookup.
 *
 * `depth` is how many scope-stack levels (spec §2.2) the compiled
 * statement had pushed at the point of the reference. The caller needs it
 * to land on the right frame: the full stack is the compiler's levels
 * stacked on top of the caller's, so a `^` escaping from `depth` 1 means
 * the caller's innermost record, and from `depth` 0 means the one above
 * that.
 */
export interface OuterResolver {
    /** A scalar the caller already holds (`^.field`, `$`, a `let` variable), to bind as a parameter. */
    resolve(expr: Expression, depth: number): { found: true; value: unknown } | { found: false; reason: string };
    /** The record `frameIndex` levels outside the compiled statement, innermost first. */
    resolveRecord(frameIndex: number): { found: true; record: OuterRecord } | { found: false; reason: string };
    /** The row a local name holds (a loop variable over a table). Only a path assignment asks (X6). */
    resolveNamedRecord?(name: string): { found: true; record: OuterRecord } | { found: false; reason: string };
    /**
     * The record of a real table that a host input holds at this expression (`request`, or `request.order` inside an object),
     * so a read through one of its links follows the key it holds, as for `.` (flows WFC.4). Not found for any other expression.
     */
    resolveHostRecord?(expr: Expression): { found: true; record: OuterRecord } | { found: false; reason: string };
    /**
     * A part that is a user or a set of users and does not read the row (MN.4, P11), already listed through the directory
     * port: a user id (`null` for a missing `USER?`) or the ids of a set. `undefined` means this part is not one of them.
     */
    boundUsers?(expr: Expression): string | string[] | null | undefined;
}

const NO_OUTER_REASON = 'reaches outside the query being compiled, with no enclosing runtime scope to supply it';

export const NO_OUTER_SCOPE: OuterResolver = {
    resolve: () => ({ found: false, reason: NO_OUTER_REASON }),
    resolveRecord: () => ({ found: false, reason: NO_OUTER_REASON })
};

class CompileError extends Error {
    constructor(
        reason: string,
        readonly code?: DiagnosticCode,
        readonly params?: DiagnosticParams
    ) {
        super(reason);
    }
}

function fail(reason: string): never {
    throw new CompileError(reason);
}

/** A refusal with a stable code from the registry. */
function failCoded<C extends DiagnosticCode>(code: C, ...args: ParamsArgs<C>): never {
    const message = coded(code, ...args);
    throw new CompileError(message.reason, code, message.params);
}

interface NamedEntry {
    alias: string;
    table: string;
}

interface SqlScope {
    /** The SQL alias qualifying bare `.field` at this level. */
    alias: string;
    table: string;
    /** `FROM ... AS x` / `JOIN ... AS y` names, reachable as `x.field` or `#x`. */
    named: Map<string, NamedEntry>;
    /** Set once a `GROUPBY` is in effect, so `KEY` has something to resolve to. */
    groupKeys?: GroupKey[];
    /** For each group key that walks a relation: the SQL of the joined column it groups by. */
    groupKeySql?: Map<Expression, string>;
    /** For each group key whose value is a record (`GROUPBY .customer.region`): the table of that record. */
    groupKeyTable?: Map<Expression, string>;
    /** The `LEFT JOIN` clauses those keys need, in order. */
    groupJoins?: string[];
    /** `SELECT ... AS n` names, which `ORDERBY` may reference by name. */
    selectAliases?: Set<string>;
}

/** A reference to a *row*, as opposed to a scalar value. */
type RowRef =
    | { kind: 'scope'; alias: string; table: string }
    | { kind: 'key'; table: string; keyExpr: string }
    | { kind: 'outer'; table: string | undefined; keyExpr: string; held?: (column: string) => unknown };

/** A table to read rows from, plus every predicate that narrows it — the shape every aggregate/`EXISTS` subquery is built from. */
interface CollectionSource {
    table: string;
    alias: string;
    predicates: string[];
    /** A to-many relation (`.orders`) also says which column links a row back to its owner, and the owner's key. An `INSERT` sets it. */
    link?: { column: string; value: string };
}

/** How a path assignment operator maps to the operator of `SET` (spec §9.3, §10.3). `?=` has no `SET` form: it is a `COALESCE`. */
const PATH_OPERATORS: Record<string, string> = { '=': ':', '+=': '+:', '-=': '-:', '*=': '*:', '/=': '/:', '|=': ':|', '?=': '?:' };

/** One step of a record path: a field, with its `!` and how many `[filter]` follow it. */
interface PathNode {
    node: CurrentRecord | MemberAccessNode;
    field: string;
    vivify: boolean;
    filters: number;
}
type MemberAccessNode = Extract<Expression, { $type: 'MemberAccess' }>;

/** A relation step of a path, with the tables it joins. */
interface PathStep {
    node: PathNode;
    owner: string;
    field: string;
    kind: 'ref' | 'collection';
    target: string;
    vivify: boolean;
}

interface PathShape {
    nodes: PathNode[];
    leaf: PathNode;
    steps: PathStep[];
    leafColumn: MinabColumnSchema;
    /** The table that owns the final column, or the table of the final relation. */
    leafTable: string;
    /** A to-many step is on the path: the final rows are many. */
    toMany: boolean;
    rootExpr: Expression;
}

/** One relation step before the last column. A step with `vivify` has two statements. */
export type PathStage = { vivify: false } | { vivify: true; table: string; check: SqlQuery; create: SqlQuery };

export interface PathWritePlan {
    stages: PathStage[];
    final: SqlQuery;
}

export type PathWriteResult = { ok: true; plan: PathWritePlan } | { ok: false; reason: string; code: DiagnosticCode; params: DiagnosticParams };

/** The steps of a path from its root, without the root. `[filter]` marks the step before it. */
function pathNodes(expr: Expression, refuse: (reason: string) => never): PathNode[] {
    if (isFilterAccess(expr)) {
        const nodes = pathNodes(expr.receiver, refuse);
        if (nodes.length === 0) refuse('a filter needs a to-many relation before it');
        nodes[nodes.length - 1].filters++;
        return nodes;
    }
    if (isTupleAccess(expr)) return refuse('a record path cannot use a position; a position is for a JSON array (spec §3.5)');
    if (isMemberAccess(expr)) return [...pathNodes(expr.receiver, refuse), { node: expr, field: expr.member, vivify: !!expr.vivify, filters: 0 }];
    if (isCurrentRecord(expr) && expr.field) return [{ node: expr, field: expr.field, vivify: !!expr.vivify, filters: 0 }];
    return [];
}

/** The expression a path starts at: `.`, `^` or a name. */
function pathRoot(expr: Expression): Expression {
    let current = expr;
    for (;;) {
        if (isFilterAccess(current) || isTupleAccess(current)) current = current.receiver;
        else if (isMemberAccess(current)) current = current.receiver;
        else if (isCurrentRecord(current) && current.field) return { $type: 'CurrentRecord' } as CurrentRecord;
        else return current;
    }
}

/** A value for a `jsonb` parameter. A `Big` becomes a JSON number (D17). */
function jsonText(value: unknown): string {
    return JSON.stringify(value, function (this: Record<string, unknown>, key: string, item: unknown) {
        const raw = this[key];
        return raw instanceof Big ? jsonNumber(raw) : item;
    });
}

/**
 * The SQL name of each Minab type, for `CAST` and for typed parameters. `INTEGER` is `bigint`:
 * a column is `bigint` (`src/host/ddl.ts`), and an `INTEGER` value may be as large as the
 * interpreter's safe range (spec §7.2), which `integer` cannot hold. So `CAST("3000000000" AS INTEGER)`
 * is `3000000000` in both runtimes.
 */
const SQL_TYPES: Record<LogicalTypeBase, string> = {
    TEXT: 'text',
    CITEXT: 'citext',
    INTEGER: 'bigint',
    DECIMAL: 'numeric',
    BOOLEAN: 'boolean',
    DATE: 'date',
    TIME: 'time',
    DATETIME: 'timestamp',
    UUID: 'uuid',
    JSON: 'jsonb'
};

/** The type a bare parameter gets when Postgres has nothing to infer it from (`$1 + $2`, `-$1`): the `CAST` names. */
const PARAM_TYPES: Record<LogicalTypeBase, string> = SQL_TYPES;

/** True for SQL that is one bound parameter, `$n`: Postgres sees no type there. */
/** A JSON `null` answers SQL `NULL` (spec §5.6). A value that already did is not wrapped again. */
function asNullFreeJson(sql: string): string {
    return sql.startsWith('NULLIF(') && sql.endsWith(", 'null'::jsonb)") ? sql : `NULLIF(${sql}, 'null'::jsonb)`;
}

function isBareParam(sql: string): boolean {
    return /^\$\d+$/.test(sql);
}

const COMPARISONS: Record<string, string> = {
    '==': 'IS NOT DISTINCT FROM',
    '!=': 'IS DISTINCT FROM',
    '<': '<',
    '<=': '<=',
    '>': '>',
    '>=': '>=',
    LIKE: 'LIKE'
};

/** The `jsonb_typeof` name of each kind that `is` / `isnot` can test, besides `null` (spec §5.6). */
const JSON_KINDS: Record<string, string> = {
    ArrayKind: 'array',
    ObjectKind: 'object',
    StringKind: 'string',
    NumberKind: 'number',
    BooleanKind: 'boolean'
};

const ARITHMETIC: Record<string, string> = {
    '+': '+',
    '-': '-',
    '*': '*',
    '/': '/',
    '%': '%'
};

/**
 * `\` is integer division, cut toward zero (D14). Postgres `div` on `numeric` does exactly that,
 * and a zero divisor raises `22012`. The operands are cast to `numeric` first, so two `INTEGER`
 * columns do not take the `integer` path with its own overflow rules.
 */
function wholeDivisionSql(a: string, b: string): string {
    return `div((${a})::numeric, (${b})::numeric)`;
}

/**
 * `/` gives a `DECIMAL` with 16 digits after the point, rounded half away from zero (D14).
 * Postgres's own `numeric` division keeps only about 16 significant digits, so a large
 * quotient would lose decimals, and `round` after it could round twice. This form is exact:
 * `div` cuts an exact integer, and a product (never a division) puts the point back.
 * It reads `N = floor(2 * |a| * 10^16 / |b|)`, then `floor((N + 1) / 2)` is the rounded
 * value times 10^16. A zero divisor raises `22012` (division by zero).
 */
function divisionSql(a: string, b: string): string {
    const [x, y] = [`(${a})::numeric`, `(${b})::numeric`];
    return `(sign(${x}) * sign(${y}) * div(div(abs(${x}) * 20000000000000000, abs(${y})) + 1, 2) * 0.0000000000000001)`;
}

/** `SELECT .`: the whole row, the same as `SELECT *` (spec §10.1 uses it in `INSERT ... VALUES FROM ... SELECT .`). */
function isWholeRow(clause: { items: { expression: Expression; alias?: string }[] }): boolean {
    const [only] = clause.items;
    return clause.items.length === 1 && !only.alias && isCurrentRecord(only.expression) && !only.expression.field;
}

function quoteIdent(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
}

// ---- group expression fragments (P2) ----------------------------------

/** The alias of the group row while a group expression compiles. It never reaches the fragment: its columns are holes. */
const GROUP_ALIAS = '_group';

/** What `compileGroupExpression` answers: one SQL expression, or why there is none. */
export type GroupExpressionSql = { ok: true; sql: string } | { ok: false; reason: string; code: DiagnosticCode; params: DiagnosticParams };

/**
 * Text a fragment must never hold before the host's columns go in: a statement, a subquery, a comment, a statement
 * end or a quoted name. User text is not in the SQL at this point (literals are still `$n`), so a match is always
 * the compiler's own SQL, for something the fragment cannot have.
 */
const STATEMENT_TEXT = /\bSELECT\b|;|--|\/\*|"/i;

/** A hole for the host's SQL of one column: `\u0001<index>\u0001`. The marks are no SQL, and user text is not in the SQL yet. */
const HOLE = (index: number) => `\u0001${index}\u0001`;

/** A number literal as SQL: exact decimal text. A negative number is in parentheses, so `a - -1` never reads as a comment. */
function numberSql(value: unknown): string {
    const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value);
    if (!/^-?\d+(\.\d+)?$/.test(text)) fail(`the number ${text} has no exact SQL form`);
    return text.startsWith('-') ? `(${text})` : text;
}

/**
 * A value as a SQL literal. Text is quoted with `'` doubled. Text with `\` uses the `E'...'` form with `\` doubled
 * too, which reads the same whatever `standard_conforming_strings` says. A literal like this has the type "unknown"
 * in Postgres until its place gives it one, just like a parameter.
 */
function literalSql(value: unknown, numberLiteral: boolean): string {
    if (value === null || value === undefined) return 'NULL';
    if (numberLiteral) return numberSql(value);
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    if (typeof value === 'number') return `'${numberSql(value).replace(/[()]/g, '')}'`;
    if (typeof value !== 'string') fail('a value of this kind has no SQL literal');
    // Postgres text cannot hold a NUL character, and a NUL would end the statement text early.
    if (value.includes('\u0000')) fail('text with a NUL character has no SQL literal');
    const quoted = value.replace(/'/g, "''");
    return value.includes('\\') ? `E'${quoted.replace(/\\/g, '\\\\')}'` : `'${quoted}'`;
}

export class MinabSqlCompiler {
    constructor(
        private readonly schema: SchemaProvider,
        private readonly typeChecker?: MinabTypeChecker,
        private readonly scopeResolver?: MinabScopeResolver
    ) {}

    /** `+` joins texts (D13): it is `||` in SQL. The static type tells text from numbers. */
    private isTextSum(expr: BinaryExpression): boolean {
        if (isStringLiteral(expr.left) || isStringLiteral(expr.right)) return true;
        try {
            const inferred = this.typeChecker?.inferType(expr);
            return !!inferred?.ok && inferred.type.kind === 'scalar' && inferred.type.base === 'TEXT';
        } catch {
            return false;
        }
    }

    /** Compile a pipeline `Query` (spec §4) to a full `SELECT`. */
    compileQuery(query: Query, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock): SqlResult {
        return this.run(ctx => this.query(query, ctx, []), outer, clock);
    }

    /**
     * Compile a single expression as a one-row, one-column `SELECT` —
     * how the interpreter pushes down a relational subexpression
     * (`EXISTS(#Booking[...])`, `COUNT(.orders[...])`, a scalar subquery)
     * and reads one value back.
     */
    compileValue(expr: Expression, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock): SqlResult {
        return this.run(ctx => `SELECT ${this.expression(expr, ctx, [])} AS "value"`, outer, clock);
    }

    /**
     * Compile a collection (`.orders`, `#Order[...]`) to a `SELECT` of its rows. A loop (X4)
     * reads its rows with it. `table` is the table of the rows. Answers `ok: false` when the
     * expression is not a collection.
     */
    compileRows(expr: Expression, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock): SqlResult & { table?: string } {
        let table: string | undefined;
        const result = this.run(
            ctx => {
                const source = this.collectionSource(expr, ctx, []);
                table = source.table;
                const scope: SqlScope = {
                    alias: source.alias,
                    table: source.table,
                    named: new Map([[source.alias, { alias: source.alias, table: source.table }]])
                };
                const physical = this.sqlTable(source.table);
                const where = source.predicates.length > 0 ? ` WHERE ${source.predicates.join(' AND ')}` : '';
                return `SELECT ${this.star(scope)} FROM ${quoteIdent(physical)} AS ${quoteIdent(source.alias)}${where}`;
            },
            outer,
            clock
        );
        return result.ok ? { ...result, table } : result;
    }

    /**
     * Compile a group expression (P1) to one SQL expression for the host's own `SELECT … GROUP BY …` (P2).
     * `column` gives the host's SQL for one column of the group row, by schema name; it is called once for each
     * column the expression reads, and its answer goes in parentheses. Literals are written into the text (no `$n`),
     * a zero divisor gives `NULL`, and the fragment never holds a statement, a subquery or a comment.
     * A number answer is `numeric`; a `COUNT` alone is `bigint`.
     */
    compileGroupExpression(expr: Expression, groupTable: string, column: (name: string) => string, clock?: BuiltinClock): GroupExpressionSql {
        const holes: string[] = [];
        const compiled = this.run(
            ctx => {
                ctx.group = {
                    column: name => {
                        const at = holes.indexOf(name);
                        return HOLE(at >= 0 ? at : holes.push(name) - 1);
                    }
                };
                const scope: SqlScope = { alias: GROUP_ALIAS, table: this.table(groupTable).name, named: new Map() };
                const sql = this.expression(expr, ctx, [scope]);
                if (STATEMENT_TEXT.test(sql)) fail('this part needs a subquery or a table, and a group expression reads only the rows of its group');
                // A number answer is `numeric`: exact, never a float. A `COUNT` alone keeps Postgres's `bigint`. An
                // `INTEGER` answer is `numeric` too, because a whole-number type could cut a decimal branch of an `if`.
                const base = this.baseOf(expr);
                const count = isCallExpression(expr) && isNameRef(expr.callee) && expr.callee.name === 'COUNT';
                const typed = (base === 'DECIMAL' || base === 'INTEGER') && !count ? `CAST(${sql} AS numeric)` : sql;
                const literals = ctx.params.map((value, i) => literalSql(value, ctx.numeric.has(i)));
                const columns = holes.map(name => `(${column(name)})`);
                // One pass, so the host's text and the literals are never read again.
                return typed.replace(/\$(\d+)|\u0001(\d+)\u0001/g, (_match, param: string | undefined, hole: string | undefined) =>
                    param !== undefined ? literals[Number(param) - 1] : columns[Number(hole)]
                );
            },
            NO_OUTER_SCOPE,
            clock
        );
        return compiled.ok ? { ok: true, sql: compiled.query.text } : compiled;
    }

    /**
     * Flows WFC.1: a condition on the row of one table as one SQL boolean, for the host's own `WHERE`. `.` is the row
     * `alias` of `table`: a column is `"alias"."sqlName"`, and every value is a parameter from `$1`. A stored (or
     * program) function call is copied in, as inside a query. The caller checks first that the condition reads nothing
     * but the row's own columns (`compileRowSql` in `src/runtime/prepare.ts`).
     */
    compileRowCondition(expr: Expression, table: string, alias: string, clock?: BuiltinClock): SqlResult {
        return this.run(
            ctx => {
                const scope: SqlScope = { alias, table: this.table(table).name, named: new Map() };
                return this.condition(expr, ctx, [scope]);
            },
            NO_OUTER_SCOPE,
            clock
        );
    }

    /**
     * Compile an `INSERT`, `UPDATE` or `DELETE` (X5) to one parameterized statement. Every value is a
     * bound parameter. `outer` supplies what the statement reads from outside (the record, variables).
     */
    compileWrite(statement: WriteStatementNode, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock): SqlResult {
        return this.run(ctx => this.write(statement, ctx), outer, clock);
    }

    private run(build: (ctx: Ctx) => string, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock, pathRoots = false): SqlResult {
        const ctx = new Ctx(outer, clock, pathRoots);
        try {
            const text = build(ctx);
            return { ok: true, query: { text, params: ctx.params } };
        } catch (e) {
            if (e instanceof CompileError) {
                return e.code
                    ? { ok: false, reason: e.message, code: e.code, params: e.params ?? {} }
                    : { ok: false, reason: e.message, code: 'compile.notSql', params: { reason: e.message } };
            }
            throw e;
        }
    }

    // ---- writes (X5) -----------------------------------------------------

    private write(statement: WriteStatementNode, ctx: Ctx): string {
        if (isInsertStatement(statement)) return this.insert(statement, ctx);
        return 'setClause' in statement ? this.update(statement, ctx) : this.delete(statement, ctx);
    }

    /** The rows an `UPDATE` or `DELETE` ranges over: a table, a relation of the record, either of them filtered. */
    private writeSource(target: Expression, ctx: Ctx): CollectionSource {
        if (isTupleAccess(target) || !this.looksLikeCollection(target, ctx, [])) failCoded('compile.writeTarget');
        return this.collectionSource(target, ctx, []);
    }

    private writableColumn(table: string, name: string): MinabColumnSchema {
        const column = this.schema.getColumn(table, name);
        if (!column || column.type.kind !== 'scalar') failCoded('compile.writeColumn', { table, column: name });
        return column;
    }

    private scopeFor(alias: string, table: string): SqlScope {
        return { alias, table, named: new Map([[alias, { alias, table }]]) };
    }

    private insert(statement: InsertStatement, ctx: Ctx): string {
        const target = statement.target;
        // An INSERT adds rows to a table. A filter on the target would say nothing.
        if (isFilterAccess(target) || isTupleAccess(target) || !this.looksLikeCollection(target, ctx, [])) failCoded('compile.writeTarget');
        const source = this.collectionSource(target, ctx, []);
        const { table, link } = source;
        const into = quoteIdent(this.sqlTable(table));
        const payload = statement.payload;

        const objects = isJsonObjectLiteral(payload)
            ? [payload]
            : isListLiteral(payload) && payload.items.length > 0 && payload.items.every(isJsonObjectLiteral)
              ? (payload.items as JsonObjectLiteral[])
              : undefined;
        if (objects) {
            const keys = [...new Set(objects.flatMap(o => o.properties.map(p => p.key)))];
            const columns = keys.map(key => this.writableColumn(table, key));
            const names = columns.map(c => quoteIdent(c.sqlName ?? c.name));
            // A relation target sets its link column itself, unless the row names it.
            const extra = link && !names.includes(quoteIdent(link.column)) ? link : undefined;
            if (names.length === 0 && !extra) {
                if (objects.length > 1) fail('INSERT of several empty objects has no SQL form');
                return `INSERT INTO ${into} DEFAULT VALUES`;
            }
            const rows = objects.map(object => {
                const cells = keys.map(key => {
                    const property = object.properties.find(p => p.key === key);
                    if (!property) return 'DEFAULT';
                    // `{ id }` is `{ id: id }`.
                    return this.expression(property.value ?? ({ $type: 'NameRef', name: key } as NameRef), ctx, []);
                });
                return `(${(extra ? [...cells, extra.value] : cells).join(', ')})`;
            });
            return `INSERT INTO ${into} (${(extra ? [...names, quoteIdent(extra.column)] : names).join(', ')}) VALUES ${rows.join(', ')}`;
        }

        // Rows from a query or from a table: the columns are matched by name.
        let inner: string;
        let names: string[];
        if (isQuery(payload)) {
            const from: { table?: string } = {};
            inner = this.query(payload, ctx, [], from);
            const clause = payload.selectClause;
            if (!clause || clause.all || clause.items.length === 0 || isWholeRow(clause)) {
                names = this.commonColumns(from.table!, table);
            } else {
                names = clause.items.map(item => {
                    const name = item.alias ?? this.fieldName(item.expression);
                    if (!name) failCoded('compile.writeNeedsName');
                    return name;
                });
            }
        } else {
            const rows = this.collectionSource(payload, ctx, []);
            const where = rows.predicates.length > 0 ? ` WHERE ${rows.predicates.join(' AND ')}` : '';
            const scope = this.scopeFor(rows.alias, rows.table);
            inner = `SELECT ${this.star(scope)} FROM ${quoteIdent(this.sqlTable(rows.table))} AS ${quoteIdent(rows.alias)}${where}`;
            names = this.commonColumns(rows.table, table);
        }
        const columns = names.map(name => this.writableColumn(table, name));
        const physical = columns.map(c => quoteIdent(c.sqlName ?? c.name));
        const extra = link && !physical.includes(quoteIdent(link.column)) ? link : undefined;
        const selected = names.map(quoteIdent);
        return (
            `INSERT INTO ${into} (${(extra ? [...physical, quoteIdent(extra.column)] : physical).join(', ')}) ` +
            `SELECT ${(extra ? [...selected, extra.value] : selected).join(', ')} FROM (${inner}) AS ${quoteIdent(ctx.freshAlias())}`
        );
    }

    /** The scalar columns that a source table and a target table both have, by Minab name. */
    private commonColumns(source: string, target: string): string[] {
        const wanted = new Set(
            this.table(target)
                .columns.filter(c => c.type.kind === 'scalar')
                .map(c => c.name)
        );
        return this.table(source)
            .columns.filter(c => c.type.kind === 'scalar' && wanted.has(c.name))
            .map(c => c.name);
    }

    /** The name a bare field gives to its `SELECT` column: `.total` is `total`. */
    private fieldName(expr: Expression): string | undefined {
        return isCurrentRecord(expr) ? expr.field : isMemberAccess(expr) ? expr.member : undefined;
    }

    /**
     * `WHERE`, `ORDERBY` and `LIMIT` of an `UPDATE` or `DELETE`. Without `ORDERBY` and `LIMIT` the
     * statement filters the rows itself. With them, SQL has no `UPDATE ... LIMIT`, so the rows come from a key
     * subquery: `WHERE pk IN (SELECT pk ... ORDER BY ... LIMIT n)`.
     */
    private writeRows(
        statement: UpdateStatement | DeleteStatement,
        source: CollectionSource,
        ctx: Ctx,
        build: (alias: string, scope: SqlScope) => string
    ): { alias: string; set: string; where: string } {
        const scope = this.scopeFor(source.alias, source.table);
        const physical = quoteIdent(this.sqlTable(source.table));
        const predicates = [...source.predicates, ...(statement.whereClause ? [this.condition(statement.whereClause.condition, ctx, [scope])] : [])];
        const ordered = statement.orderByClause !== undefined || statement.limitClause !== undefined;
        if (!ordered) {
            return { alias: source.alias, set: build(source.alias, scope), where: predicates.length > 0 ? ` WHERE ${predicates.join(' AND ')}` : '' };
        }
        const key = quoteIdent(this.primaryKey(source.table));
        const outerAlias = ctx.freshAlias();
        const set = build(outerAlias, this.scopeFor(outerAlias, source.table));
        const where = predicates.length > 0 ? ` WHERE ${predicates.join(' AND ')}` : '';
        const orderBy = statement.orderByClause
            ? ` ORDER BY ${statement.orderByClause.items
                  .map(i => `${this.expression(i.expression, ctx, [scope])}${i.direction === 'DESC' ? ' DESC' : ''}`)
                  .join(', ')}`
            : '';
        const limit = statement.limitClause
            ? ` LIMIT ${statement.limitClause.limit}${statement.limitClause.offset !== undefined ? ` OFFSET ${statement.limitClause.offset}` : ''}`
            : '';
        const inner = `SELECT ${quoteIdent(source.alias)}.${key} FROM ${physical} AS ${quoteIdent(source.alias)}${where}${orderBy}${limit}`;
        return { alias: outerAlias, set, where: ` WHERE ${quoteIdent(outerAlias)}.${key} IN (${inner})` };
    }

    private update(statement: UpdateStatement, ctx: Ctx): string {
        const source = this.writeSource(statement.target, ctx);
        const assignments = statement.setClause.assignments;
        if (assignments.length === 0) failCoded('compile.writeEmptySet');
        const rows = this.writeRows(statement, source, ctx, (alias, scope) =>
            assignments.map(assignment => this.assignment(assignment, source.table, alias, scope, ctx)).join(', ')
        );
        return `UPDATE ${quoteIdent(this.sqlTable(source.table))} AS ${quoteIdent(rows.alias)} SET ${rows.set}${rows.where}`;
    }

    private delete(statement: DeleteStatement, ctx: Ctx): string {
        const source = this.writeSource(statement.target, ctx);
        const rows = this.writeRows(statement, source, ctx, () => '');
        return `DELETE FROM ${quoteIdent(this.sqlTable(source.table))} AS ${quoteIdent(rows.alias)}${rows.where}`;
    }

    /** One `SET` item. `+:` joins text or adds numbers by the type of the column (spec §10.3). */
    private assignment(assignment: SetAssignment, table: string, alias: string, scope: SqlScope, ctx: Ctx): string {
        this.writableColumn(table, assignment.key);
        return this.setItem(table, assignment.key, assignment.operator, this.expression(assignment.value, ctx, [scope]), alias);
    }

    /** `column = value` for one operator of `SET` (or of a path assignment). `value` is SQL. */
    private setItem(table: string, key: string, operator: string, value: string, alias: string): string {
        const column = this.writableColumn(table, key);
        if (column.type.kind !== 'scalar') failCoded('compile.writeColumn', { table, column: key });
        const name = quoteIdent(column.sqlName ?? column.name);
        const current = `${quoteIdent(alias)}.${name}`;
        const base = column.type.type.base;
        const array = column.type.type.array;
        const numeric = !array && (base === 'INTEGER' || base === 'DECIMAL');
        const text = !array && (base === 'TEXT' || base === 'CITEXT');
        switch (operator) {
            case ':':
                return `${name} = ${value}`;
            case '+:':
                if (text) return `${name} = ${current} || ${value}`;
                if (numeric) return `${name} = ${current} + ${value}`;
                break;
            case '-:':
                if (numeric) return `${name} = ${current} - ${value}`;
                break;
            case '*:':
                if (numeric) return `${name} = ${current} * ${value}`;
                break;
            case '/:':
                if (numeric) return `${name} = ${divisionSql(current, value)}`;
                break;
            case ':|':
                if (!array && base === 'JSON') return `${name} = COALESCE(${current}, '{}'::jsonb) || ${value}`;
                break;
            case '?:':
                return `${name} = COALESCE(${current}, ${value})`;
        }
        fail(`"${operator}" cannot be used on the ${array ? `${base}[]` : base} column "${key}"`);
    }

    // ---- path assignment and JSON arrays (X6) --------------------------

    /**
     * Compile `target op value;` where the target is a record path (spec §9.3). `value` is already
     * evaluated by the interpreter and is bound as a parameter. The answer is a list of stages (one for
     * each relation step before the last column, so a dry run can follow a created row) and the
     * statement that sets the value. A `!` step gets two statements: one that asks if the link is
     * empty, and one that creates the row and links it.
     */
    compilePathAssign(statement: AssignmentStatement, value: unknown, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock): PathWriteResult {
        try {
            const shape = this.pathShape(statement, new Ctx(outer, clock, true));
            const build = (make: (ctx: Ctx) => string): SqlQuery => {
                const result = this.run(make, outer, clock, true);
                if (!result.ok) throw new CompileError(result.reason, result.code, result.params);
                return result.query;
            };
            const stages = shape.steps.map((step): PathStage => {
                if (!step.vivify) return { vivify: false };
                const check = build(ctx => this.vivifyCheck(shape, step, ctx));
                const create = build(ctx => this.vivifyCreate(shape, step, ctx));
                return { vivify: true, table: step.target, check, create };
            });
            const final = build(ctx => this.pathFinal(statement, shape, value, ctx));
            return { ok: true, plan: { stages, final } };
        } catch (e) {
            if (e instanceof CompileError) {
                return e.code
                    ? { ok: false, reason: e.message, code: e.code, params: e.params ?? {} }
                    : { ok: false, reason: e.message, code: 'compile.notSql', params: { reason: e.message } };
            }
            throw e;
        }
    }

    /** The relation steps and the final column of a path, from the schema. */
    private pathShape(statement: AssignmentStatement, ctx: Ctx): PathShape {
        const writePath = (reason: string): never => failCoded('compile.writePath', { reason });
        const nodes = pathNodes(statement.target, writePath);
        if (nodes.length === 0) writePath('the target must start with "." or a record variable');
        const leaf = nodes[nodes.length - 1];
        const rootExpr = pathRoot(statement.target);
        const root = this.rowRef(rootExpr, ctx, []);
        if (!root) writePath('the path must start at a record: ".", "^" or a loop variable over a table');
        let table = this.tableOf(root!);
        const steps: PathStep[] = [];
        let toMany = false;
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            const column = this.columnSchema(table, node.field);
            const isLeaf = i === nodes.length - 1;
            if (column.type.kind === 'scalar') {
                if (!isLeaf) writePath(`"${node.field}" is a column, not a relation`);
                if (node.filters > 0) writePath(`"${node.field}" is a column and cannot have a filter`);
                return { nodes, leaf, steps, leafColumn: column, leafTable: table, toMany, rootExpr };
            }
            if (toMany) writePath(`"${node.field}" comes after a to-many step`);
            const isMany = column.type.kind === 'collection';
            if (!isMany && node.filters > 0) writePath(`"${node.field}" is not a collection and cannot have a filter`);
            // `|=` on a relation creates the missing record by itself (spec §9.3).
            const implied = isLeaf && statement.operator === '|=' && !isMany;
            if (node.vivify && isMany) failCoded('type.vivifyOnCollection', { member: node.field });
            steps.push({
                node,
                owner: table,
                field: node.field,
                kind: column.type.kind,
                target: column.type.table,
                vivify: !isMany && (node.vivify || implied)
            });
            toMany = isMany;
            table = column.type.table;
            if (isLeaf) return { nodes, leaf, steps, leafColumn: column, leafTable: table, toMany, rootExpr };
        }
        return writePath('the path is empty');
    }

    /** The expression of the owner of a step: the receiver, or the current record for `.field`. */
    private stepOwner(node: PathNode): Expression {
        return node.node.$type === 'MemberAccess' ? (node.node as { receiver: Expression }).receiver : ({ $type: 'CurrentRecord' } as CurrentRecord);
    }

    private vivifyOwner(step: PathStep, ctx: Ctx): { key: string; alias: string; fk: string } {
        const owner = this.rowRef(this.stepOwner(step.node), ctx, []);
        if (!owner) failCoded('compile.writePath', { reason: `"${step.field}" has no owning record here` });
        const column = this.columnSchema(step.owner, step.field);
        return { key: this.identity(owner!), alias: ctx.freshAlias(), fk: this.refForeignKey(step.owner, column) };
    }

    private vivifyCheck(_shape: PathShape, step: PathStep, ctx: Ctx): string {
        const { key, alias, fk } = this.vivifyOwner(step, ctx);
        const a = quoteIdent(alias);
        return `SELECT (${a}.${quoteIdent(fk)} IS NULL) AS "missing" FROM ${quoteIdent(this.sqlTable(step.owner))} AS ${a} WHERE ${a}.${quoteIdent(this.primaryKey(step.owner))} = ${key}`;
    }

    private vivifyCreate(_shape: PathShape, step: PathStep, ctx: Ctx): string {
        const { key, alias, fk } = this.vivifyOwner(step, ctx);
        const a = quoteIdent(alias);
        const created = quoteIdent(this.primaryKey(step.target));
        return (
            `WITH "_created" AS (INSERT INTO ${quoteIdent(this.sqlTable(step.target))} DEFAULT VALUES RETURNING ${created}) ` +
            `UPDATE ${quoteIdent(this.sqlTable(step.owner))} AS ${a} SET ${quoteIdent(fk)} = (SELECT ${created} FROM "_created") ` +
            `WHERE ${a}.${quoteIdent(this.primaryKey(step.owner))} = ${key} AND ${a}.${quoteIdent(fk)} IS NULL`
        );
    }

    /** The statement that sets the value: one `UPDATE` of the rows the path ends at. */
    private pathFinal(statement: AssignmentStatement, shape: PathShape, value: unknown, ctx: Ctx): string {
        const { leaf, leafColumn } = shape;
        const operator = statement.operator;
        const writePath = (reason: string): never => failCoded('compile.writePath', { reason });
        let table: string;
        let alias: string;
        let where: string;
        if (leafColumn.type.kind === 'scalar') {
            // The rows that own the column: one row, or the rows of a to-many step with its filters.
            const ownerExpr = this.stepOwner(leaf);
            if (shape.toMany) {
                const source = this.collectionSource(ownerExpr, ctx, []);
                table = source.table;
                alias = source.alias;
                where = source.predicates.join(' AND ');
            } else {
                const owner = this.rowRef(ownerExpr, ctx, []);
                if (!owner) writePath(`"${leaf.field}" has no owning record here`);
                table = shape.leafTable;
                alias = ctx.freshAlias();
                where = `${quoteIdent(alias)}.${quoteIdent(this.primaryKey(table))} = ${this.identity(owner!)}`;
            }
            const op = PATH_OPERATORS[operator];
            if (!op) writePath(`"${operator}" cannot be used here`);
            const set = this.setItem(table, leaf.field, op, this.bindColumnValue(ctx, leafColumn, value), alias);
            return `UPDATE ${quoteIdent(this.sqlTable(table))} AS ${quoteIdent(alias)} SET ${set} WHERE ${where}`;
        }
        // A relation at the end: an object sets (merges) fields of the related record, or of each record of a to-many step.
        if (operator !== '=' && operator !== '|=') writePath(`"${operator}" cannot be used on a relation`);
        if (typeof value !== 'object' || value === null || Array.isArray(value)) writePath('a relation takes an object: { field: value }');
        const target = statement.target;
        table = shape.leafTable;
        if (leafColumn.type.kind === 'collection') {
            const source = this.collectionSource(target, ctx, []);
            alias = source.alias;
            where = source.predicates.join(' AND ');
        } else {
            const row = this.rowRef(target, ctx, []);
            if (!row) writePath(`"${leaf.field}" has no record here`);
            alias = ctx.freshAlias();
            where = `${quoteIdent(alias)}.${quoteIdent(this.primaryKey(table))} = ${this.identity(row!)}`;
        }
        const entries = Object.entries(value as Record<string, unknown>);
        if (entries.length === 0) failCoded('compile.writeEmptySet');
        const sets = entries.map(([key, item]) => this.setItem(table, key, ':', this.bindColumnValue(ctx, this.writableColumn(table, key), item), alias));
        return `UPDATE ${quoteIdent(this.sqlTable(table))} AS ${quoteIdent(alias)} SET ${sets.join(', ')} WHERE ${where}`;
    }

    /** A value in a statement, bound as a parameter. A `JSON` column takes JSON text. */
    private bindColumnValue(ctx: Ctx, column: MinabColumnSchema, value: unknown): string {
        if (column.type.kind === 'scalar' && column.type.type.base === 'JSON' && !column.type.type.array && value !== null && value !== undefined) {
            return `${ctx.bind(jsonText(value))}::jsonb`;
        }
        return ctx.bind(value ?? null);
    }

    /**
     * The row and the `JSON` column that a `JSON`-array target names (`.tags`, `.doctor.tags`, `customer.tags`).
     * Answers `undefined` when the expression is not a scalar column (it is a table or a relation).
     */
    private jsonColumn(base: Expression, ctx: Ctx): { table: string; column: MinabColumnSchema; key: string } | undefined {
        if (!(isCurrentRecord(base) && base.field) && !isMemberAccess(base)) return undefined;
        const field = isCurrentRecord(base) ? base.field! : (base as { member: string }).member;
        const ownerExpr = isMemberAccess(base) ? base.receiver : ({ $type: 'CurrentRecord' } as CurrentRecord);
        if (this.looksLikeCollection(ownerExpr, ctx, []) || isFilterAccess(ownerExpr) || isTupleAccess(ownerExpr)) return undefined;
        const owner = this.rowRef(ownerExpr, ctx, []);
        if (!owner) return undefined;
        const table = this.tableOf(owner);
        const column = this.schema.getColumn(table, field);
        if (!column || column.type.kind !== 'scalar' || column.type.type.base !== 'JSON') return undefined;
        return { table, column, key: this.identity(owner) };
    }

    /** Is this expression a `JSON` column of one record? The interpreter asks before it picks the table path or the array path of a write. */
    isJsonColumn(base: Expression, outer: OuterResolver = NO_OUTER_SCOPE): boolean {
        try {
            return this.jsonColumn(base, new Ctx(outer, undefined, true)) !== undefined;
        } catch (e) {
            if (e instanceof CompileError) return false;
            throw e;
        }
    }

    /** `SELECT <column> AS "value" FROM <table> WHERE <key>`: the stored value of a `JSON` column, read before it is changed. */
    compileJsonRead(base: Expression, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock): SqlResult {
        return this.run(
            ctx => {
                const target = this.jsonColumnOrFail(base, ctx);
                const alias = quoteIdent(ctx.freshAlias());
                const name = quoteIdent(target.column.sqlName ?? target.column.name);
                return `SELECT ${alias}.${name} AS "value" FROM ${quoteIdent(this.sqlTable(target.table))} AS ${alias} WHERE ${alias}.${quoteIdent(this.primaryKey(target.table))} = ${target.key}`;
            },
            outer,
            clock,
            true
        );
    }

    /** `UPDATE <table> SET <column> = <array> WHERE <key>`: writes the whole new `JSON` value back (ADR 0001). */
    compileJsonWrite(base: Expression, value: unknown, outer: OuterResolver = NO_OUTER_SCOPE, clock?: BuiltinClock): SqlResult {
        return this.run(
            ctx => {
                const target = this.jsonColumnOrFail(base, ctx);
                const alias = quoteIdent(ctx.freshAlias());
                const name = quoteIdent(target.column.sqlName ?? target.column.name);
                return `UPDATE ${quoteIdent(this.sqlTable(target.table))} AS ${alias} SET ${name} = ${this.bindColumnValue(ctx, target.column, value)} WHERE ${alias}.${quoteIdent(this.primaryKey(target.table))} = ${target.key}`;
            },
            outer,
            clock,
            true
        );
    }

    private jsonColumnOrFail(base: Expression, ctx: Ctx) {
        const target = this.jsonColumn(base, ctx);
        if (!target) failCoded('compile.writeTarget');
        return target!;
    }

    // ---- query ---------------------------------------------------------

    private query(query: Query, ctx: Ctx, outerScopes: SqlScope[], sourceOut?: { table?: string }): string {
        const source = this.querySource(query, ctx, outerScopes);
        if (sourceOut) sourceOut.table = source.table;
        const scope = this.scopeOf(query, source);
        const scopes = [scope, ...outerScopes];
        this.joinGroupKeys(query, scope, ctx, scopes);

        // Compiled in SQL's own textual order so `$1`, `$2`, ... read left
        // to right in the emitted statement.
        const select = this.selectClause(query, ctx, scopes);
        const from = this.fromClause(query, scope, ctx, scopes);
        // A related collection brings its own predicates (`<fk> = <outer key>`, `[filter]`). The user's WHERE follows them.
        const predicates = [...source.predicates, ...(query.whereClause ? [this.condition(query.whereClause.condition, ctx, scopes)] : [])];
        const where = predicates.length > 0 ? ` WHERE ${predicates.join(' AND ')}` : '';
        const groupBy = query.groupByClause ? ` GROUP BY ${query.groupByClause.keys.map(k => this.groupKey(k.expression, ctx, scopes)).join(', ')}` : '';
        const having = query.havingClause ? ` HAVING ${this.condition(query.havingClause.condition, ctx, scopes)}` : '';
        const orderBy = query.orderByClause
            ? ` ORDER BY ${query.orderByClause.items
                  .map(i => `${this.expression(i.expression, ctx, scopes)}${i.direction === 'DESC' ? ' DESC' : ''}`)
                  .join(', ')}`
            : '';
        const limit = query.limitClause
            ? ` LIMIT ${query.limitClause.limit}${query.limitClause.offset !== undefined ? ` OFFSET ${query.limitClause.offset}` : ''}`
            : '';

        return `${select}${from}${where}${groupBy}${having}${orderBy}${limit}`;
    }

    private scopeOf(query: Query, source: CollectionSource): SqlScope {
        const { table, alias } = source;
        const named = new Map<string, NamedEntry>([[alias, { alias, table }]]);
        // `FROM .orders[...] AS o`: the user's name and the generated alias are the same row.
        if (query.alias) named.set(query.alias, { alias, table });
        for (const join of query.joins) {
            const joinTable = this.table(join.source).name;
            named.set(join.alias, { alias: join.alias, table: joinTable });
        }
        const scope: SqlScope = { alias, table, named };
        if (query.groupByClause) {
            scope.groupKeys = query.groupByClause.keys;
        }
        scope.selectAliases = new Set((query.selectClause?.items ?? []).flatMap(i => (i.alias ? [i.alias] : [])));
        return scope;
    }

    /**
     * The table a query reads, the alias that names its rows, and the predicates that narrow them
     * (none for a plain table). The predicates of a related collection bind their parameters here,
     * before the SELECT list, so in that one form `$n` does not follow the text order.
     */
    private querySource(query: Query, ctx: Ctx, outerScopes: SqlScope[]): CollectionSource {
        const source = query.source;
        if (isTableRef(source) || isNamedScope(source)) {
            const table = this.table(source.name).name;
            return { table, alias: query.alias ?? table, predicates: [] };
        }
        // `FROM .orders` or `FROM .orders[.status == "x"]` — a collection field on an enclosing record.
        return this.collectionSource(source, ctx, outerScopes);
    }

    private fromClause(query: Query, scope: SqlScope, ctx: Ctx, scopes: SqlScope[]): string {
        const physical = this.sqlTable(scope.table);
        const source = scope.alias === physical ? ` FROM ${quoteIdent(physical)}` : ` FROM ${quoteIdent(physical)} AS ${quoteIdent(scope.alias)}`;
        const joins = query.joins.map(join => {
            const keyword = join.cross ? 'CROSS JOIN' : join.left ? 'LEFT JOIN' : 'JOIN';
            const target = `${quoteIdent(this.sqlTable(join.source))} AS ${quoteIdent(join.alias)}`;
            if (join.cross) return ` ${keyword} ${target}`;
            if (!join.condition) fail(`"${join.alias}" is joined without an ON condition`);
            return ` ${keyword} ${target} ON ${this.expression(join.condition, ctx, scopes)}`;
        });
        return source + joins.join('') + (scope.groupJoins ?? []).join('');
    }

    /**
     * A `GROUPBY` key such as `.customer.country` walks a relation. A
     * subquery per use would not match the `GROUP BY` expression (Postgres
     * rejects it as an ungrouped column), so each hop becomes one `LEFT JOIN`
     * and the key is the joined column. `LEFT` keeps rows whose relation is
     * null: they form one `null` group (spec §7.7 rule 1).
     */
    private joinGroupKeys(query: Query, scope: SqlScope, ctx: Ctx, scopes: SqlScope[]): void {
        for (const { expression: key } of query.groupByClause?.keys ?? []) {
            const path: string[] = [];
            let base: Expression = key;
            while (isMemberAccess(base)) {
                path.unshift(base.member);
                base = base.receiver;
            }
            let row: { alias: string; table: string } | undefined;
            if (isCurrentRecord(base) && base.field && scopes.length > 0) {
                path.unshift(base.field);
                row = { alias: scope.alias, table: scope.table };
            } else if (isNameRef(base) || isNamedScope(base)) {
                row = this.lookupNamed(base.name, [scope]);
            }
            if (!row || path.length < 2) continue;
            let current = row;
            const joins: string[] = [];
            for (const field of path.slice(0, -1)) {
                const column = this.columnSchema(current.table, field);
                if (column.type.kind !== 'ref') break;
                const target = this.table(column.type.table).name;
                const alias = ctx.freshGroupAlias();
                joins.push(
                    ` LEFT JOIN ${quoteIdent(target)} AS ${quoteIdent(alias)} ON ${quoteIdent(alias)}.${quoteIdent(this.primaryKey(target))} = ${quoteIdent(current.alias)}.${quoteIdent(this.refForeignKey(current.table, column))}`
                );
                current = { alias, table: target };
            }
            if (joins.length !== path.length - 1) continue;
            const last = this.columnSchema(current.table, path[path.length - 1]);
            if (last.type.kind === 'collection') continue;
            (scope.groupJoins ??= []).push(...joins);
            if (last.type.kind === 'ref') {
                // A record key (`GROUPBY .customer.region`) groups by the link's key column on the joined row,
                // so `KEY.name` reads the record through a grouped column.
                (scope.groupKeySql ??= new Map()).set(key, `${quoteIdent(current.alias)}.${quoteIdent(this.refForeignKey(current.table, last))}`);
                (scope.groupKeyTable ??= new Map()).set(key, last.type.table);
                continue;
            }
            (scope.groupKeySql ??= new Map()).set(key, `${quoteIdent(current.alias)}.${quoteIdent(last.sqlName ?? last.name)}`);
        }
    }

    /** The group key that is the same relation path as `expr` (same source text), when the key was joined. */
    private sameAsGroupKey(expr: Expression, scopes: SqlScope[]): Expression | undefined {
        const scope = scopes[0];
        if (!isMemberAccess(expr) || !scope?.groupKeySql) return undefined;
        const text = (e: Expression) => e.$cstNode?.text.replace(/\s+/g, '');
        const wanted = text(expr);
        if (!wanted) return undefined;
        return [...scope.groupKeySql.keys()].find(key => key !== expr && text(key) === wanted && !scope.groupKeyTable?.has(key));
    }

    /** `KEY.<name>` over several keys: the key with that name (D22). `undefined` for any other expression. */
    private namedKey(expr: Expression, scopes: SqlScope[]): GroupKey | undefined {
        if (!isMemberAccess(expr) || !isGroupKeyRef(expr.receiver)) return undefined;
        const keys = scopes[0]?.groupKeys;
        if (!keys) fail('KEY is only valid after a GROUPBY clause');
        if (keys.length === 1) return undefined;
        const key = keys.find(k => groupKeyName(k) === expr.member);
        if (!key) failCoded('query.keyNeedsName', { keys: this.keyNames(scopes[0]) });
        return key;
    }

    private keyNames(scope: SqlScope): string {
        return (scope.groupKeys ?? []).flatMap(k => groupKeyName(k) ?? []).join(', ');
    }

    /** A `GROUPBY` key as SQL: the joined column when `joinGroupKeys` made one, else the plain expression. */
    private groupKey(key: Expression, ctx: Ctx, scopes: SqlScope[]): string {
        const scope = scopes[0];
        const known = scope?.groupKeySql?.get(key);
        if (known !== undefined) return known;
        // Compiled once: `KEY` and `GROUP BY` must carry the same parameters, or Postgres sees two different expressions.
        const sql = this.expression(key, ctx, scopes);
        if (scope) (scope.groupKeySql ??= new Map()).set(key, sql);
        return sql;
    }

    private selectClause(query: Query, ctx: Ctx, scopes: SqlScope[]): string {
        const clause = query.selectClause;
        if (!clause || clause.all || clause.items.length === 0 || isWholeRow(clause)) {
            return `SELECT ${clause?.distinct ? 'DISTINCT ' : ''}${this.star(scopes[0])}`;
        }
        const items = clause.items.map(item => {
            const sql = this.expression(item.expression, ctx, scopes);
            const alias = item.alias ?? this.renamedField(item.expression, ctx, scopes);
            return alias ? `${sql} AS ${quoteIdent(alias)}` : sql;
        });
        return `SELECT ${clause.distinct ? 'DISTINCT ' : ''}${items.join(', ')}`;
    }

    /**
     * The Minab name of a bare field in a `SELECT` item without `AS`, when
     * the column's `sqlName` is different. Without this alias the row would
     * come back keyed by the physical name.
     */
    private renamedField(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string | undefined {
        const field = isCurrentRecord(expr) ? expr.field : isMemberAccess(expr) ? expr.member : undefined;
        if (!field) return undefined;
        const table = isCurrentRecord(expr) ? this.currentTable(ctx, scopes) : this.staticTable(expr, ctx, scopes);
        const column = table ? this.schema.getColumn(table, field) : undefined;
        return column?.type.kind === 'scalar' && column.sqlName !== undefined && column.sqlName !== column.name ? column.name : undefined;
    }

    /**
     * `*`. A row must keep Minab names as keys, so when a column has a
     * `sqlName` the columns are listed with `AS <Minab name>`. Otherwise
     * plain `*` is the same and shorter.
     */
    private star(scope: SqlScope): string {
        const entries = [...scope.named.values()];
        const renamed = entries.some(e => this.table(e.table).columns.some(c => c.type.kind === 'scalar' && c.sqlName !== undefined && c.sqlName !== c.name));
        if (!renamed) return '*';
        return entries
            .flatMap(e =>
                this.table(e.table).columns.flatMap(c => {
                    if (c.type.kind === 'collection') return [];
                    if (c.type.kind === 'ref') return c.type.foreignKey ? [`${quoteIdent(e.alias)}.${quoteIdent(c.type.foreignKey)}`] : [];
                    return [`${quoteIdent(e.alias)}.${quoteIdent(c.sqlName ?? c.name)} AS ${quoteIdent(c.name)}`];
                })
            )
            .join(', ');
    }

    // ---- expressions ---------------------------------------------------

    /** A literal with a fraction is a `DECIMAL`: it is bound as its own text, so Postgres reads it exactly (D17). */
    private numberLiteralValue(expr: NumberLiteral): number | string {
        const text = expr.$cstNode?.text;
        return text?.includes('.') ? text : expr.value;
    }

    /**
     * A `WHERE`, `HAVING` or filter condition. There a row is kept only when the condition is
     * `TRUE`, so SQL's `NULL` and `FALSE` keep the same rows. Under `AND` and `OR` (and nowhere
     * else) this stays true, so a comparison reached only through them may keep its plain form,
     * which Postgres can answer with an index (D46).
     */
    private condition(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string {
        ctx.truthPosition = true;
        return this.expression(expr, ctx, scopes);
    }

    private expression(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string {
        // Only the node right under `condition` (or under `AND`/`OR` there) is in a truth position.
        const truth = ctx.truthPosition;
        ctx.truthPosition = false;
        const users = this.userExpression(expr, ctx, scopes, truth);
        if (users !== undefined) return users;
        const directory = this.directoryPart(expr, ctx);
        if (directory) failCoded('compile.directoryInSql', { part: directory });
        if (isBinaryExpression(expr)) return this.binary(expr, ctx, scopes, truth);
        if (isStringLiteral(expr)) return ctx.bind(expr.value);
        if (isNumberLiteral(expr)) return ctx.bind(this.numberLiteralValue(expr), true);
        if (isBooleanLiteral(expr)) return expr.value === 'true' ? 'TRUE' : 'FALSE';
        if (isNullLiteral(expr)) return 'NULL';
        if (isUnaryExpression(expr)) return this.unary(expr, ctx, scopes);
        if (isCallExpression(expr)) return this.call(expr, ctx, scopes);
        if (isCastExpr(expr)) {
            const compiled = this.expression(expr.value, ctx, scopes);
            // A bare parameter is read as text by `CAST`, so `CAST($1 AS bigint)` refuses "2.5": give it its type first.
            const numeric = isNumberLiteral(expr.value) || NUMERIC_BASES.has(this.baseOf(expr.value) as LogicalTypeBase);
            const operand = isBareParam(compiled) && numeric ? this.typedParam(expr.value, compiled) : compiled;
            // A `JSON` value converts only when its kind fits the target; otherwise `eval.castFailed`, as in the interpreter (spec §5.5).
            if (!expr.targetType.array && this.baseOf(expr.value) === 'JSON')
                return this.jsonCast(isBareParam(operand) ? `${ctx.rebindAsJson(operand)}::jsonb` : operand, expr.targetType);
            // A decimal as text has no trailing zeros (D16): `2.50` is "2.5", like the interpreter.
            const trimmed = this.isDecimalToText(expr) ? `trim_scale(${operand})` : operand;
            // A `DATETIME` becomes a `DATE` or a `TIME` in the run's time zone, not the session's (D21).
            const target = expr.targetType;
            if (!target.array && (target.base === 'DATE' || target.base === 'TIME') && this.baseOf(expr.value) === 'DATETIME') {
                return `CAST((CAST(${operand} AS timestamptz) AT TIME ZONE ${ctx.sqlClock.zone()}) AS ${this.sqlType(target)})`;
            }
            if (!target.array && target.base === 'DATETIME') {
                const from = this.baseOf(expr.value);
                // A `DATETIME` is an instant. Text without a zone, and a `DATE`, are read in the run's time zone (D21).
                if (from === 'DATETIME') return operand;
                if (from === 'DATE') return `(CAST(${operand} AS timestamp) AT TIME ZONE ${ctx.sqlClock.zone()})`;
                if (from === 'TEXT' || from === 'CITEXT') {
                    const zoned = `CAST(${operand} AS text) ~* '\\d:\\d{2}(:\\d{2}(\\.\\d+)?)?\\s*(Z|[+-]\\d{2}(:?\\d{2})?)$'`;
                    return `(CASE WHEN ${zoned} THEN CAST(${operand} AS timestamptz) ELSE CAST(${operand} AS timestamp) AT TIME ZONE ${ctx.sqlClock.zone()} END)`;
                }
            }
            // Postgres casts `boolean` to `integer` only: `true` is `1`, `false` is `0` (spec §5.5).
            if (!target.array && target.base === 'INTEGER' && this.baseOf(expr.value) === 'BOOLEAN') return `CAST(CAST(${operand} AS integer) AS bigint)`;
            return `CAST(${trimmed} AS ${this.sqlType(target)})`;
        }
        if (isSubquery(expr)) return `(${this.query(expr.query, ctx, scopes)})`;
        if (isIfExpr(expr)) return this.ifExpr(expr, ctx, scopes);
        if (isSwitchExpr(expr)) return this.switchExpr(expr, ctx, scopes);
        if (isBlock(expr)) return this.branch(expr, ctx, scopes);
        if (isTypeTestExpression(expr)) return this.typeTest(expr, ctx, scopes);
        if (isJsonObjectLiteral(expr)) return this.jsonObject(expr, ctx, scopes);
        if (isListLiteral(expr)) return this.jsonArray(expr, ctx, scopes);
        // `$` (spec §6.2) is always the host's, never a column: the value
        // of the field under validation, bound as a parameter.
        if (isFieldValue(expr)) return this.outerScalar(expr, ctx, scopes.length);
        const jsonKey = this.jsonKey(expr, ctx, scopes);
        if (jsonKey) return jsonKey;
        if (isCurrentRecord(expr) || isMemberAccess(expr) || isGroupKeyRef(expr) || isNameRef(expr)) {
            return this.fieldOrOuter(expr, ctx, scopes);
        }
        if (isParentRecord(expr) || isNamedScope(expr)) {
            fail(`"${expr.$type}" refers to a record, not a value — use one of its fields`);
        }
        fail(`"${expr.$type}" has no SQL form (it belongs to the interpreted layer)`);
    }

    /**
     * The text of a part that reads users or groups, which a query cannot do yet (P11; MN.4 lets through the parts that
     * do not depend on the row). A special user, a group, `!`, `&` and `|` always do. `+`, `-` and `IN` do when an
     * operand is a user or a set, and so does a read of a user column or of a column of a user.
     */
    private directoryPart(expr: Expression, ctx: Ctx): string | undefined {
        const text = expr.$cstNode?.text ?? 'this part';
        if (isSpecialUserRef(expr) || isGroupRef(expr)) return text;
        if (isUnaryExpression(expr)) return expr.operator === '!' ? text : undefined;
        const readsDirectory = (operand: Expression): boolean => {
            try {
                const inferred = this.typeChecker?.inferType(operand);
                return !!inferred?.ok && (inferred.type.kind === 'record' || inferred.type.kind === 'collection') && isDirectoryTable(inferred.type.table);
            } catch {
                return false;
            }
        };
        if (isBinaryExpression(expr)) {
            // Name the operand that depends on the row; the one already listed is fine (P11).
            const unlisted = [expr.left, expr.right].find(operand => readsDirectory(operand) && ctx.outer.boundUsers?.(operand) === undefined);
            if (expr.operator === '&' || expr.operator === '|') return unlisted?.$cstNode?.text ?? text;
            if (['+', '-', 'IN'].includes(expr.operator) && (readsDirectory(expr.left) || readsDirectory(expr.right))) return unlisted?.$cstNode?.text ?? text;
            return undefined;
        }
        if (isMemberAccess(expr)) return readsDirectory(expr.receiver) || readsDirectory(expr) ? text : undefined;
        if (isCurrentRecord(expr) && expr.field) return readsDirectory(expr) ? text : undefined;
        return undefined;
    }

    // ---- users and groups in a query (MN.4, P11) ------------------------

    /**
     * The largest parts of `root` that are a user or a set of users and do not depend on the row of any query inside `root`
     * (`@currentUser`, `@@Sales`, `teamMates(@currentUser)`, `findUser('usr_1')`, set operators and filters over these).
     * The caller lists each through the directory port, then gives the answer back as `OuterResolver.boundUsers`.
     * A `.` inside a filter of a set is that set's user, so it does not count as the row.
     */
    directoryParts(root: AstNode): { node: Expression; set: boolean }[] {
        const parts: { node: Expression; set: boolean }[] = [];
        const usersOf = (node: AstNode): 'user' | 'set' | undefined => {
            if (!isExpression(node) || !this.typeChecker) return undefined;
            try {
                const inferred = this.typeChecker.inferType(node);
                if (!inferred.ok || (inferred.type.kind !== 'record' && inferred.type.kind !== 'collection') || inferred.type.table !== USER_TABLE)
                    return undefined;
                return inferred.type.kind === 'record' ? 'user' : 'set';
            } catch {
                return undefined;
            }
        };
        const visit = (node: AstNode): void => {
            const kind = usersOf(node);
            if (kind && this.isRowFree(node, root)) {
                parts.push({ node: node as Expression, set: kind === 'set' });
                return;
            }
            for (const child of AstUtils.streamContents(node)) visit(child);
        };
        visit(root);
        return parts;
    }

    /** True when nothing under `node` reads a scope that belongs to `root` but not to `node` itself. */
    private isRowFree(node: AstNode, root: AstNode): boolean {
        const resolver = this.scopeResolver;
        if (!resolver) return false;
        const inside = (inner: AstNode, outer: AstNode): boolean => {
            for (let n: AstNode | undefined = inner; n; n = n.$container) if (n === outer) return true;
            return false;
        };
        for (const part of [node, ...AstUtils.streamAllContents(node)]) {
            // The name of a function in a call is not a read of any scope.
            if (isNameRef(part) && part.$container && isCallExpression(part.$container) && part.$container.callee === part) continue;
            const found = isCurrentRecord(part)
                ? resolver.resolveCurrentRecordBase(part)
                : isParentRecord(part)
                  ? resolver.resolveParentRecord(part)
                  : isNamedScope(part)
                    ? resolver.resolveNamedScope(part)
                    : isNameRef(part)
                      ? resolver.resolveNameRef(part)
                      : isGroupKeyRef(part)
                        ? resolver.resolveGroupKeyRef(part)
                        : undefined;
            if (!found) continue;
            if (!found.found) return false;
            const owner = found.scope.owner;
            if (!inside(owner, node) && inside(owner, root)) return false;
        }
        return true;
    }

    /** A user or a set of users in SQL: a part the caller listed, or a user column of a row in this query. */
    private userOperand(expr: Expression, ctx: Ctx, scopes: SqlScope[]): UserOperand | undefined {
        const bound = ctx.outer.boundUsers?.(expr);
        if (bound !== undefined) {
            if (Array.isArray(bound)) return { kind: 'set', sql: `${ctx.bind(bound)}::text[]`, bound: 'ids' };
            return { kind: 'user', sql: bound === null ? 'NULL::text' : `${ctx.bind(bound)}::text`, bound: bound === null ? 'null' : 'id' };
        }
        let alias: string | undefined;
        let table: string | undefined;
        let field: string | undefined;
        if (isCurrentRecord(expr) && expr.field && scopes.length > 0) {
            [alias, table, field] = [scopes[0].alias, scopes[0].table, expr.field];
        } else if (isMemberAccess(expr)) {
            const mark = ctx.mark();
            let row: RowRef | undefined;
            try {
                row = this.rowRef(expr.receiver, ctx, scopes);
            } catch (e) {
                if (!(e instanceof CompileError)) throw e;
            }
            ctx.reset(mark);
            if (row?.kind !== 'scope') return undefined;
            [alias, table, field] = [row.alias, row.table, expr.member];
        }
        const column = table && field ? this.schema.getColumn(table, field) : undefined;
        if (!alias || !column || column.type.kind === 'scalar' || column.type.table !== USER_TABLE) return undefined;
        // A `user` column holds the id as text; a `users` column holds a text array of ids (P10).
        if (column.type.kind === 'ref')
            return { kind: 'user', sql: `${quoteIdent(alias)}.${quoteIdent(column.type.foreignKey ?? column.sqlName ?? column.name)}`, bound: false };
        if (column.type.kind === 'collection') return { kind: 'set', sql: `${quoteIdent(alias)}.${quoteIdent(column.sqlName ?? column.name)}`, bound: false };
        return undefined;
    }

    /**
     * `==`, `!=` and `IN` between users and sets, `EXISTS` and `COUNT` of a set, and a listed part by itself. Everything is
     * compared by id, and `null` is an ordinary value (spec §7.7): `null IN set` is `false`. `undefined` means this is not
     * one of those, or a part depends on the row, so the caller goes on (and refuses it with `compile.directoryInSql`).
     */
    private userExpression(expr: Expression, ctx: Ctx, scopes: SqlScope[], truth: boolean): string | undefined {
        const mark = ctx.mark();
        const give = (sql: string | undefined): string | undefined => {
            if (sql === undefined) ctx.reset(mark);
            return sql;
        };
        if (ctx.outer.boundUsers?.(expr) !== undefined) return this.userOperand(expr, ctx, scopes)?.sql;
        if (isBinaryExpression(expr) && (expr.operator === '==' || expr.operator === '!=' || expr.operator === 'IN')) {
            const [l, r] = [this.userOperand(expr.left, ctx, scopes), this.userOperand(expr.right, ctx, scopes)];
            if (!l || !r || l.kind !== 'user') return give(undefined);
            const never = (sql: string) => (truth ? sql : `COALESCE(${sql}, FALSE)`);
            if (expr.operator === 'IN') return never(r.kind === 'set' ? `${l.sql} = ANY(${r.sql})` : `${l.sql} = ${r.sql}`);
            if (r.kind !== 'user') return give(undefined);
            if (expr.operator === '!=') return `${l.sql} IS DISTINCT FROM ${r.sql}`;
            // An id never equals `NULL`, so `=` gives the same rows as a null-safe test and Postgres can use an index.
            return l.bound === 'id' || r.bound === 'id' ? never(`${l.sql} = ${r.sql}`) : `${l.sql} IS NOT DISTINCT FROM ${r.sql}`;
        }
        if (isCallExpression(expr) && isNameRef(expr.callee) && ['EXISTS', 'COUNT'].includes(expr.callee.name) && expr.args.length === 1) {
            const arg = expr.args[0];
            const overlap = isBinaryExpression(arg) && arg.operator === '&' && expr.callee.name === 'EXISTS';
            const [l, r] = overlap
                ? [this.userOperand(arg.left, ctx, scopes), this.userOperand(arg.right, ctx, scopes)]
                : [this.userOperand(arg, ctx, scopes), undefined];
            if (!l || l.kind !== 'set' || (overlap && r?.kind !== 'set')) return give(undefined);
            if (overlap) return `COALESCE(${l.sql} && ${r!.sql}, FALSE)`;
            return expr.callee.name === 'EXISTS' ? `COALESCE(cardinality(${l.sql}) > 0, FALSE)` : `CAST(COALESCE(cardinality(${l.sql}), 0) AS bigint)`;
        }
        return give(undefined);
    }

    // ---- if, switch, is, JSON literals (spec §5.6, §7.3, §9) -------------

    /** `if c { a } else { b }` is `CASE WHEN c THEN a ELSE b END`. Without `else`, the answer is `NULL`. */
    private ifExpr(expr: IfExpr, ctx: Ctx, scopes: SqlScope[]): string {
        const condition = this.expression(expr.condition, ctx, scopes);
        const then = this.branch(expr.thenBranch, ctx, scopes);
        const otherwise = expr.elseIf ?? expr.elseBranch;
        const fallback = otherwise ? this.branch(otherwise, ctx, scopes) : 'NULL';
        return `CASE WHEN ${condition} THEN ${then} ELSE ${fallback} END`;
    }

    /**
     * `switch s { a => x, _ => d }` is `CASE s WHEN a THEN x ELSE d END`.
     * A `null` case value cannot use that form (`= NULL` never matches),
     * so a switch with one uses `CASE WHEN s IS NULL THEN …` for every arm.
     * An arm with several values becomes several `WHEN`s with one result.
     */
    private switchExpr(expr: SwitchExpr, ctx: Ctx, scopes: SqlScope[]): string {
        const compiled = this.expression(expr.subject, ctx, scopes);
        // A bare parameter as the subject (`switch 1.0 { 1 => … }`) and its bare arm values get their types:
        // Postgres would compare them as text.
        const bareSubject = isBareParam(compiled);
        const subject = bareSubject ? this.typedParam(expr.subject, compiled) : compiled;
        const armValue = (value: Expression) => {
            const sql = this.expression(value, ctx, scopes);
            return bareSubject && isBareParam(sql) ? this.typedParam(value, sql) : sql;
        };
        const searched = expr.cases.some(arm => arm.values.some(isNullLiteral));
        const arms: string[] = [];
        for (const arm of expr.cases) {
            for (const value of arm.values) {
                const when = !searched ? armValue(value) : isNullLiteral(value) ? `${subject} IS NULL` : `${subject} = ${armValue(value)}`;
                // The result is compiled again for each value, so `$n` follows the text order.
                arms.push(`WHEN ${when} THEN ${this.branch(arm.result, ctx, scopes)}`);
            }
        }
        const fallback = this.branch(expr.defaultResult, ctx, scopes);
        return `CASE${searched ? '' : ` ${subject}`} ${arms.join(' ')} ELSE ${fallback} END`;
    }

    /**
     * The result of an `if` or `switch` arm. A block with statements has no SQL
     * form: a statement cannot run inside a query. A block with only a tail is its tail.
     * A literal result gets its type (`$1::text`), because `CASE` over bare parameters
     * would read them as text.
     */
    private branch(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string {
        if (isBlock(expr)) {
            if (expr.statements.length > 0) failCoded('compile.blockInQuery');
            if (!expr.tail) fail('a block with no tail expression has no value');
            return isQuery(expr.tail) ? `(${this.query(expr.tail, ctx, scopes)})` : this.branch(expr.tail, ctx, scopes);
        }
        return this.typedValue(expr, ctx, scopes);
    }

    /** Text and number literals carry their type; everything else compiles as usual. */
    private typedValue(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string {
        if (isStringLiteral(expr)) return `${ctx.bind(expr.value)}::text`;
        if (isNumberLiteral(expr)) return `${ctx.bind(expr.value, true)}::numeric`;
        return this.expression(expr, ctx, scopes);
    }

    /** `x is null` is `x IS NULL` (a JSON `null` is `null` too, spec §5.6). The other kinds read `jsonb_typeof`, and a `null` answers `false` (`isnot`: `true`), as in the interpreter. */
    private typeTest(expr: TypeTestExpression, ctx: Ctx, scopes: SqlScope[]): string {
        const compiled = this.expression(expr.value, ctx, scopes);
        const is = expr.operator === 'is';
        const kind = isNullLiteral(expr.test) ? undefined : JSON_KINDS[expr.test.$type];
        if (!isNullLiteral(expr.test) && !kind) fail(`"${expr.test.$type}" is not a JSON kind`);
        // A `JSON` value the caller holds (a `let`, a parameter) is bound as `jsonb`, as JSON text (D47).
        // A kind test needs a `JSON` operand (the checker says so), so there any bare parameter is one.
        const holdsJson = isBareParam(compiled) && (kind !== undefined || this.baseOf(expr.value) === 'JSON');
        // Any other bare parameter gets its type: Postgres cannot type `$1 IS NULL` alone ("could not determine data type").
        const value = holdsJson ? `${ctx.rebindAsJson(compiled)}::jsonb` : isBareParam(compiled) ? this.typedParam(expr.value, compiled) : compiled;
        if (!kind) return `(${this.jsonNullAsNull(value, expr.value)} IS ${is ? '' : 'NOT '}NULL)`;
        return `(jsonb_typeof(${value}) IS ${is ? 'NOT ' : ''}DISTINCT FROM '${kind}')`;
    }

    private jsonObject(expr: JsonObjectLiteral, ctx: Ctx, scopes: SqlScope[]): string {
        const pairs = expr.properties.flatMap(property => {
            // `{ id }` is `{ id: id }`: the value is the variable of that name.
            const value = property.value ?? ({ $type: 'NameRef', name: property.key } as NameRef);
            return [`${ctx.bind(property.key)}::text`, this.typedValue(value, ctx, scopes)];
        });
        return `jsonb_build_object(${pairs.join(', ')})`;
    }

    private jsonArray(expr: ListLiteral, ctx: Ctx, scopes: SqlScope[]): string {
        return `jsonb_build_array(${expr.items.map(item => this.typedValue(item, ctx, scopes)).join(', ')})`;
    }

    /**
     * A `.field`/`alias.field`/`KEY.field` chain, or — when its base
     * reaches outside this statement — a bound parameter carrying the
     * value the caller already has in memory.
     */
    private fieldOrOuter(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string {
        if (isNameRef(expr)) {
            const param = this.inlineParams?.get(expr.name);
            if (param) return param();
            // An `ORDERBY` item naming a `SELECT ... AS n` column.
            if (scopes[0]?.selectAliases?.has(expr.name)) return quoteIdent(expr.name);
            if (this.lookupNamed(expr.name, scopes)) {
                fail(`"${expr.name}" refers to a record, not a value — use one of its fields`);
            }
            return this.outerScalar(expr, ctx, scopes.length);
        }
        if (isCurrentRecord(expr)) {
            if (!expr.field) fail('a bare "." refers to a record, not a value');
            if (scopes.length === 0) return this.outerScalar(expr, ctx, scopes.length);
            return this.column({ kind: 'scope', alias: scopes[0].alias, table: scopes[0].table }, expr.field, ctx);
        }
        if (isGroupKeyRef(expr)) {
            const keys = scopes[0]?.groupKeys;
            if (!keys) fail('KEY is only valid after a GROUPBY clause');
            if (keys.length !== 1) failCoded('query.keyNeedsName', { keys: this.keyNames(scopes[0]) });
            return this.groupKey(keys[0].expression, ctx, scopes);
        }
        const named = this.namedKey(expr, scopes);
        if (named) return this.groupKey(named.expression, ctx, scopes);
        // The path of a group key written again (`GROUPBY .customer.country SELECT .customer.country`) is that key:
        // Postgres accepts only the grouped column, not a second copy of the path.
        const sameKey = this.sameAsGroupKey(expr, scopes);
        if (sameKey) return this.groupKey(sameKey, ctx, scopes);
        if (isMemberAccess(expr)) {
            const mark = ctx.mark();
            const receiver = this.rowRef(expr.receiver, ctx, scopes);
            // A scalar field of a record the *caller* holds (`^.room_id`)
            // is already in memory — bind it rather than emitting a
            // subquery to fetch back something we were handed.
            const inMemory = receiver?.kind === 'outer' && this.columnSchema(this.tableOf(receiver), expr.member).type.kind === 'scalar';
            if (!receiver || inMemory) {
                ctx.reset(mark);
                return this.outerScalar(expr, ctx, scopes.length);
            }
            return this.column(receiver, expr.member, ctx);
        }
        fail(`"${expr.$type}" is not a field reference`);
    }

    /**
     * The row an expression denotes, or `undefined` when it escapes this
     * statement entirely (the caller then asks the `OuterResolver` for the
     * whole chain as a value, rather than trying to build SQL around a row
     * SQL can't see).
     */
    private rowRef(expr: Expression, ctx: Ctx, scopes: SqlScope[]): RowRef | undefined {
        if (isCurrentRecord(expr)) {
            const base: RowRef = scopes.length === 0 ? this.outerRow(0, ctx) : { kind: 'scope', alias: scopes[0].alias, table: scopes[0].table };
            return expr.field ? this.follow(base, expr.field, ctx) : base;
        }
        if (isParentRecord(expr)) {
            if (scopes.length < 2) {
                return this.outerRow(1 - scopes.length, ctx);
            }
            return { kind: 'scope', alias: scopes[1].alias, table: scopes[1].table };
        }
        if (isNamedScope(expr) || isNameRef(expr)) {
            const named = this.lookupNamed(expr.name, scopes);
            if (named) return { kind: 'scope', alias: named.alias, table: named.table };
            if (isNamedScope(expr)) {
                // `#Table` with no alias of that name in scope: spec §3.3's
                // "opens the whole table," which is a collection, not a row.
                fail(`"#${expr.name}" opens a whole table — use it inside an aggregate, EXISTS, or a filter`);
            }
            // A path assignment may start at a loop variable that holds a row (`customer.doctor.id = 1;`).
            if (ctx.pathRoots && ctx.outer.resolveNamedRecord) {
                const named = ctx.outer.resolveNamedRecord(expr.name);
                if (named.found) return this.heldRow(named.record, ctx);
            }
            return this.hostRow(expr, ctx);
        }
        // `KEY.<name>` over several keys, when that key is a row (a relation).
        const named = this.namedKey(expr, scopes);
        if (named) return this.rowRef(named.expression, ctx, scopes);
        if (isMemberAccess(expr)) {
            const receiver = this.rowRef(expr.receiver, ctx, scopes);
            if (!receiver) return this.hostRow(expr, ctx);
            return this.follow(receiver, expr.member, ctx);
        }
        if (isGroupKeyRef(expr)) {
            const keys = scopes[0]?.groupKeys;
            if (!keys) fail('KEY is only valid after a GROUPBY clause');
            if (keys.length !== 1) failCoded('query.keyNeedsName', { keys: this.keyNames(scopes[0]) });
            const table = scopes[0].groupKeyTable?.get(keys[0].expression);
            if (table) return { kind: 'key', table, keyExpr: this.groupKey(keys[0].expression, ctx, scopes) };
            return this.rowRef(keys[0].expression, ctx, scopes);
        }
        return undefined;
    }

    /** The record of a real table that a host input holds here (`request`, `request.order`), or `undefined` for any other expression. */
    private hostRow(expr: Expression, ctx: Ctx): RowRef | undefined {
        const host = ctx.outer.resolveHostRecord?.(expr);
        return host?.found ? this.heldRow(host.record, ctx) : undefined;
    }

    /**
     * Step from a row onto one of its `ref` columns — the related row,
     * identified by the FK value. Answers `undefined` for a scalar column,
     * which is a *value*, not a row: that distinction is what keeps
     * `.room_id == ^.room_id` an ordinary comparison rather than an
     * identity comparison between two things that aren't records.
     */
    private follow(receiver: RowRef, field: string, ctx: Ctx): RowRef | undefined {
        const table = this.tableOf(receiver);
        if (this.columnSchema(table, field).type.kind !== 'ref') return undefined;
        return {
            kind: 'key',
            table: this.refTable(table, field),
            keyExpr: this.column(receiver, field, ctx)
        };
    }

    private refTable(table: string, field: string): string {
        const column = this.columnSchema(table, field);
        if (column.type.kind !== 'ref') fail(`"${field}" is not a reference`);
        return column.type.table;
    }

    /** A scalar column off a row: a direct qualified reference when the row is a real SQL alias, a correlated scalar subquery when the row is only identified by a key. */
    private column(row: RowRef, field: string, ctx: Ctx): string {
        const table = this.tableOf(row);
        const schema = this.columnSchema(table, field);
        if (ctx.group && row.kind === 'scope' && row.alias === GROUP_ALIAS) {
            // The host writes the SQL of a column of the group row. A link has no column the host can give.
            if (schema.type.kind !== 'scalar') fail(`"${field}" is a link, and a group expression reads only plain columns of its table in SQL`);
            return ctx.group.column(schema.name);
        }
        if (schema.type.kind === 'collection') {
            fail(`"${field}" is a collection — use it inside an aggregate, EXISTS, or a filter (spec §3.4)`);
        }
        const name = schema.type.kind === 'ref' ? this.refForeignKey(table, schema) : (schema.sqlName ?? schema.name);
        if (row.kind === 'scope') {
            return `${quoteIdent(row.alias)}.${quoteIdent(name)}`;
        }
        const held = schema.type.kind === 'ref' ? this.heldKey(row, table, name, ctx) : undefined;
        return held ?? this.refSubquery({ table, keyExpr: row.keyExpr }, name, ctx);
    }

    /**
     * The key of a link, taken from the record the caller holds, bound as a parameter. That record may be new (it
     * has no row yet) or edited (its row still holds the old key), so it wins over the stored row. `undefined` when
     * the row is not one the caller holds, the schema has no column for the key, or the record does not carry it:
     * the key is then read from the stored row.
     */
    private heldKey(row: RowRef, table: string, foreignKey: string, ctx: Ctx): string | undefined {
        // A path assignment changes the links it walks while the run goes on, so the record in hand is out of date there: the stored row is read.
        if (row.kind !== 'outer' || !row.held || ctx.pathRoots) return undefined;
        const column = this.table(table).columns.find(c => c.type.kind === 'scalar' && (c.sqlName ?? c.name) === foreignKey);
        const value = column && row.held(column.name);
        return value === undefined ? undefined : ctx.bind(value);
    }

    private tableOf(row: RowRef): string {
        if (row.kind === 'outer' && !row.table) {
            fail('the host did not say which table the enclosing record belongs to');
        }
        return row.table as string;
    }

    /**
     * `(SELECT <alias>.<column> FROM <table> AS <alias> WHERE <alias>.<pk> = <key>)`.
     *
     * A subquery rather than a join because spec §7.7 rule 1 makes
     * traversal through a null `ref` evaluate to `null` — an inner join
     * would drop the row instead. The `=` here is the compiler's own join
     * predicate, not a user-written `==`, so it stays plain: a null FK
     * must match nothing, which is precisely SQL's default behavior and
     * the opposite of what `IS NOT DISTINCT FROM` would do.
     */
    private refSubquery(row: { table: string; keyExpr: string }, column: string, ctx: Ctx): string {
        const alias = ctx.freshAlias();
        const pk = this.primaryKey(row.table);
        return `(SELECT ${quoteIdent(alias)}.${quoteIdent(column)} FROM ${quoteIdent(this.sqlTable(row.table))} AS ${quoteIdent(alias)} WHERE ${quoteIdent(alias)}.${quoteIdent(pk)} = ${row.keyExpr})`;
    }

    private binary(expr: BinaryExpression, ctx: Ctx, scopes: SqlScope[], truth: boolean): string {
        const op = expr.operator;
        if (op === 'AND' || op === 'OR') {
            const side = (e: Expression) => (truth ? this.condition(e, ctx, scopes) : this.expression(e, ctx, scopes));
            const l = side(expr.left);
            return `(${l} ${op} ${side(expr.right)})`;
        }
        if (op === 'IN') {
            return this.inComparison(expr, ctx, scopes, truth);
        }
        if (op === '==' || op === '!=') {
            const identity = this.identityComparison(expr, ctx, scopes);
            if (identity) return identity;
            const [l, r] = this.textFamilySides(expr.left, expr.right, ctx, scopes);
            return `${this.jsonNullAsNull(l, expr.left)} ${COMPARISONS[op]} ${this.jsonNullAsNull(r, expr.right)}`;
        }
        const comparison = COMPARISONS[op];
        if (comparison) {
            const [l, r] = this.textFamilySides(expr.left, expr.right, ctx, scopes);
            const plain = `${l} ${comparison} ${r}`;
            // An ordering or `LIKE` with a `null` side is `false`, never SQL's `NULL` (D46).
            if (truth || (!this.canBeNull(expr.left) && !this.canBeNull(expr.right))) return plain;
            return `COALESCE(${plain}, FALSE)`;
        }
        const left = () => this.expression(expr.left, ctx, scopes);
        const right = () => this.expression(expr.right, ctx, scopes);
        // In a group expression a zero divisor gives `NULL`, as in the interpreter (P1): the statement must not fail for one cell.
        const divisor = (b: string) => (ctx.group ? `NULLIF(${b}, 0)` : b);
        if (op === '/') {
            const [a, b] = [left(), right()];
            return divisionSql(a, divisor(b));
        }
        if (op === '\\') {
            const a = left();
            return wholeDivisionSql(a, divisor(right()));
        }
        if (op === '+' && this.isTextSum(expr)) return `(${left()} || ${right()})`;
        const arithmetic = ARITHMETIC[op];
        if (arithmetic) {
            const [a, b] = this.typedSides(expr.left, expr.right, left(), right());
            return `(${a} ${arithmetic} ${op === '%' ? divisor(b) : b})`;
        }
        fail(`operator "${op}" has no SQL form`);
    }

    /**
     * The two sides of a comparison. When one side is `CITEXT` and the other is
     * `TEXT`, the text side is cast to `citext`: Postgres would compare
     * `citext = text` as plain text otherwise (D15).
     */
    private textFamilySides(left: Expression, right: Expression, ctx: Ctx, scopes: SqlScope[]): [string, string] {
        const [l, r] = this.typedSides(left, right, this.expression(left, ctx, scopes), this.expression(right, ctx, scopes));
        const [lc, rc] = [this.isCitextArg(left), this.isCitextArg(right)];
        if (lc === rc) return [l, r];
        const cast = (sql: string, isText: boolean) => (isText ? `CAST(${sql} AS citext)` : sql);
        return [cast(l, this.isTextArg(left) && !lc), cast(r, this.isTextArg(right) && !rc)];
    }

    /**
     * `$1 + $2` or `$1 < $2`: Postgres cannot choose an operator for two parameters with no type
     * ("operator is not unique"), or it compares them as text (`10 < 9` is true). So when both
     * sides are bare parameters, each one gets its Minab type. A side Postgres can type stays as it is.
     */
    private typedSides(left: Expression, right: Expression, l: string, r: string): [string, string] {
        if (!isBareParam(l) || !isBareParam(r)) return [l, r];
        return [this.typedParam(left, l), this.typedParam(right, r)];
    }

    /** A bare parameter with its type: `$1::bigint`. Without a known type, it stays as it is. */
    private typedParam(expr: Expression, sql: string): string {
        const literal = isUnaryExpression(expr) && !expr.negated && expr.operator === '-' ? expr.operand : expr;
        let base: LogicalTypeBase | undefined;
        if (isNumberLiteral(literal)) base = typeof this.numberLiteralValue(literal) === 'string' ? 'DECIMAL' : 'INTEGER';
        else if (isStringLiteral(literal)) base = 'TEXT';
        else base = this.baseOf(expr) as LogicalTypeBase | undefined;
        return base && PARAM_TYPES[base] ? `${sql}::${PARAM_TYPES[base]}` : sql;
    }

    /**
     * `IN` is repeated `==` (spec §7.7), so it is never `NULL`: `null IN [1, null]` is `true`.
     * SQL `IN` is three-valued, so the plain form is used only where it gives the same rows:
     * when no side can be `null`, or in a truth position when the value and the items are not
     * both nullable (there `NULL` and `FALSE` keep the same rows). Otherwise a list is
     * `(v IS NOT DISTINCT FROM a OR …)` and a subquery is an `EXISTS` with the same test.
     * With a `CITEXT` side, the `TEXT` side (value or list items) is cast to `citext` (D15).
     */
    private inComparison(expr: BinaryExpression, ctx: Ctx, scopes: SqlScope[], truth: boolean): string {
        const valueNullable = this.canBeNull(expr.left);
        const plainIsSafe = (itemsNullable: boolean) => (truth ? !(valueNullable && itemsNullable) : !valueNullable && !itemsNullable);
        if (isSubquery(expr.right)) {
            const item = expr.right.query.selectClause?.items[0]?.expression;
            if (plainIsSafe(!item || this.canBeNull(item))) {
                const value = this.expression(expr.left, ctx, scopes);
                return `${value} IN (${this.query(expr.right.query, ctx, scopes)})`;
            }
            // The value is written once, inside the `EXISTS`.
            const query = this.query(expr.right.query, ctx, scopes);
            return `EXISTS (SELECT 1 FROM (${query}) AS "_in"("v") WHERE "_in"."v" IS NOT DISTINCT FROM ${this.expression(expr.left, ctx, scopes)})`;
        }
        if (!isListLiteral(expr.right)) fail('IN is compiled only against a list literal or a subquery');
        const items = expr.right.items;
        const anyCitext = this.isCitextArg(expr.left) || items.some(i => this.isCitextArg(i));
        const cast = (sql: string, arg: Expression) => (anyCitext && this.isTextArg(arg) && !this.isCitextArg(arg) ? `CAST(${sql} AS citext)` : sql);
        let value = cast(this.expression(expr.left, ctx, scopes), expr.left);
        let list = items.map(i => cast(this.expression(i, ctx, scopes), i));
        if (list.length === 0) return 'FALSE';
        // Only bare parameters (`1 IN [1.0, 2.0]`): Postgres would compare them as text, so each gets its type.
        if (isBareParam(value) && list.every(isBareParam)) {
            value = this.typedParam(expr.left, value);
            list = list.map((sql, i) => this.typedParam(items[i], sql));
        }
        if (plainIsSafe(items.some(i => this.canBeNull(i)))) return `${value} IN (${list.join(', ')})`;
        // The value is repeated. That is safe: every Minab expression compiles to SQL with no side
        // effect and no volatile function (the clock is a bound parameter, D21), so each copy has the
        // same value, and a bound parameter is one `$n` used again, not a second parameter.
        return `(${list.map(item => `${value} IS NOT DISTINCT FROM ${item}`).join(' OR ')})`;
    }

    /**
     * Whether an operand can be `NULL` at run time. `false` only when that is sure: a literal,
     * a column of the current row that is not nullable, and arithmetic over those. Anything else
     * (a parameter, a relation, an aggregate, a `LEFTJOIN` side, a subquery) counts as nullable.
     */
    private canBeNull(expr: Expression): boolean {
        if (isStringLiteral(expr) || isNumberLiteral(expr) || isBooleanLiteral(expr)) return false;
        if (isUnaryExpression(expr)) return this.canBeNull(expr.operand);
        if (isBinaryExpression(expr) && ['+', '-', '*', '/', '%', '\\'].includes(expr.operator)) {
            return this.canBeNull(expr.left) || this.canBeNull(expr.right);
        }
        if (isCurrentRecord(expr) && expr.field && this.typeChecker) {
            try {
                const inferred = this.typeChecker.inferType(expr);
                return !(inferred.ok && inferred.type.kind === 'scalar' && !inferred.type.array && !inferred.type.nullable);
            } catch {
                return true;
            }
        }
        return true;
    }

    /** A `JSON` operand reads a JSON `null` as SQL `NULL` (spec §5.6), as the interpreter does. */
    private jsonNullAsNull(sql: string, expr: Expression): string {
        return this.baseOf(expr) === 'JSON' ? asNullFreeJson(sql) : sql;
    }

    /** True when the argument has type `TEXT` or `CITEXT`. */
    private isTextArg(expr: Expression): boolean {
        if (!this.typeChecker) return false;
        try {
            const inferred = this.typeChecker.inferType(expr);
            return inferred.ok && inferred.type.kind === 'scalar' && !inferred.type.array && (inferred.type.base === 'TEXT' || inferred.type.base === 'CITEXT');
        } catch {
            return false;
        }
    }

    /**
     * `. != ^` (spec §6.1) compares two *records*, which SQL can only do
     * by their identity — so both sides compile to their primary key.
     * Returns `undefined` when neither side is a record, leaving ordinary
     * value comparison to the caller.
     */
    private identityComparison(expr: BinaryExpression, ctx: Ctx, scopes: SqlScope[]): string | undefined {
        const mark = ctx.mark();
        const left = this.rowRef(expr.left, ctx, scopes);
        const right = this.rowRef(expr.right, ctx, scopes);
        if (!left && !right) {
            ctx.reset(mark);
            return undefined;
        }
        if (!left || !right) {
            fail('cannot compare a record against a value — compare one of its fields instead');
        }
        const op = expr.operator === '==' ? 'IS NOT DISTINCT FROM' : 'IS DISTINCT FROM';
        return `${this.identity(left)} ${op} ${this.identity(right)}`;
    }

    private identity(row: RowRef): string {
        if (row.kind === 'scope') return `${quoteIdent(row.alias)}.${quoteIdent(this.primaryKey(row.table))}`;
        return row.keyExpr;
    }

    private unary(expr: UnaryExpression, ctx: Ctx, scopes: SqlScope[]): string {
        // `-5` binds as one number: Postgres cannot apply `-` to an untyped parameter (`-$1`).
        if (!expr.negated && expr.operator === '-' && isNumberLiteral(expr.operand)) {
            const value = this.numberLiteralValue(expr.operand);
            return ctx.bind(typeof value === 'string' ? `-${value}` : -value, true);
        }
        const operand = this.expression(expr.operand, ctx, scopes);
        if (expr.negated) return `(NOT ${operand})`;
        // `-x` with `x` a bound value: `-$1` has no type, so the parameter gets one.
        return `(${expr.operator}${isBareParam(operand) ? this.typedParam(expr.operand, operand) : operand})`;
    }

    // ---- built-in functions (spec §5.3.1) -------------------------------

    private call(expr: CallExpression, ctx: Ctx, scopes: SqlScope[]): string {
        const callee = expr.callee;
        if (isNameRef(callee) && this.schema.getHostFunction(callee.name)) {
            // A host function is the host's code. Emitting `name(...)` would call a database function of that name.
            failCoded('compile.hostFunctionInSql', { name: callee.name });
        }
        if (isNameRef(callee) && !isBuiltinName(callee.name)) {
            // Only inside a query: a call outside one belongs to the interpreter, which runs the function.
            const decl = scopes.length > 0 ? findUserFunction(expr, callee.name, this.storedLookup) : undefined;
            if (decl) return this.inlineCall(decl, expr, ctx, scopes);
        }
        if (!isNameRef(callee) || !isBuiltinName(callee.name)) {
            // A user `fn` runs in the interpreter. Emitting `name(...)` would call a database function of that name: a wrong answer.
            fail(
                isNameRef(callee)
                    ? `"${callee.name}" is a user function — it has no SQL form (it belongs to the interpreted layer)`
                    : 'only the built-in aggregate/predicate functions have a SQL form'
            );
        }
        const builtin = getBuiltin(callee.name)!;
        if (builtin.kind === 'scalar') return this.scalarCall(builtin, expr, ctx, scopes);
        const name = builtin.name;
        const arg = expr.args[0];
        if (!arg || expr.args.length !== 1) fail(`${name} takes one argument`);

        // `COUNT` of a `JSON` value counts the elements of an array, and is 0 for anything else (spec §5.3.1). In a grouped query it stays the group's count.
        if (!ctx.group && name === 'COUNT' && this.baseOf(arg) === 'JSON' && !AstUtils.getContainerOfType(expr, isQuery)?.groupByClause) {
            const value = this.jsonOperand(arg, ctx, scopes);
            return `(CASE jsonb_typeof(${value}) WHEN 'array' THEN jsonb_array_length(${value}) ELSE 0 END)`;
        }

        const source = this.tryCollectionSource(arg, ctx, scopes);
        if (source) {
            return this.aggregateOverSource(builtin, source, undefined);
        }
        // A broadcast traversal — `SUM(.orders.total)`: the collection is
        // the receiver, the aggregated value a column on its element.
        if (isMemberAccess(arg)) {
            const receiverSource = this.tryCollectionSource(arg.receiver, ctx, scopes);
            if (receiverSource) {
                const inner = {
                    alias: receiverSource.alias,
                    table: receiverSource.table
                };
                const column = this.column({ kind: 'scope', ...inner }, arg.member, ctx);
                return this.aggregateOverSource(builtin, receiverSource, column);
            }
        }
        const shape = builtin.sqlAggregate?.shape;
        if (shape === 'exists' || shape === 'every' || shape === 'some') {
            fail(`${name} needs a collection — a table, a relation field, or a filtered one`);
        }
        // An ordinary grouped aggregate over the current query scope.
        const inner = isCurrentRecord(arg) && !arg.field ? '*' : this.expression(arg, ctx, scopes);
        // A group expression must give the interpreter's answer to the last digit: its `AVG` is the sum divided by the
        // count with the `/` rule (D14). Postgres `AVG` keeps a different number of decimals. No rows: `SUM` is `NULL`.
        if (ctx.group && name === 'AVG') return divisionSql(`SUM(${inner})`, `COUNT(${inner})`);
        return `${name}(${inner})`;
    }

    /**
     * A user function with one tail expression (D23): its body is compiled in place, and each
     * parameter becomes its argument's SQL. An argument is compiled each time the body uses it.
     * That is correct, because an expression in SQL has no side effects.
     */
    private inlineCall(decl: FunctionDecl, expr: CallExpression, ctx: Ctx, scopes: SqlScope[]): string {
        const reason = inlineBlocker(decl, name => !!this.schema.getHostFunction(name), this.storedLookup);
        if (reason) failCoded('query.functionNotInlinable', { name: decl.name, reason });
        if (expr.args.length !== decl.params.length) fail(`${decl.name} takes ${decl.params.length} argument(s)`);
        const outer = this.inlineParams;
        const params = new Map<string, () => string>();
        decl.params.forEach((param, i) => {
            const arg = expr.args[i];
            // The argument belongs to the caller, so it sees the caller's parameters.
            params.set(param.name, () => this.withParams(outer, () => `(${this.expression(arg, ctx, scopes)})`));
        });
        return this.withParams(params, () => `(${this.expression(decl.tail as Expression, ctx, scopes)})`);
    }

    /** Stored functions, by name (flows WFC.1). */
    private readonly storedLookup = (name: string) => this.schema.getStoredFunction(name);

    /** The parameters of the function being inlined right now, by name. */
    private inlineParams: Map<string, () => string> | undefined;

    private withParams<T>(params: Map<string, () => string> | undefined, body: () => T): T {
        const saved = this.inlineParams;
        this.inlineParams = params;
        try {
            return body();
        } finally {
            this.inlineParams = saved;
        }
    }

    /** A scalar built-in (D20): its SQL form is in the table. Each argument also says whether it is `CITEXT`. */
    private scalarCall(builtin: BuiltinSignature, expr: CallExpression, ctx: Ctx, scopes: SqlScope[]): string {
        if (!builtin.sql) fail(`${builtin.name} has no SQL form`);
        // The unit of a date function is read from the text literal; it is not a parameter of the statement.
        // The label of a `LOG` is not used in SQL either (`LOG(x)` is `x`), and an unused parameter would fail in Postgres.
        const args: SqlArg[] = expr.args.map((arg, i) => ({
            sql: (i === builtin.unitAt && isStringLiteral(arg)) || (builtin.logs && i > 0) ? '' : this.expression(arg, ctx, scopes),
            citext: this.isCitextArg(arg),
            base: this.baseOf(arg),
            literal: isStringLiteral(arg) ? arg.value : undefined
        }));
        try {
            return builtin.sql(args, ctx.sqlClock);
        } catch (e) {
            // A built-in that has no SQL form for these arguments (flows WFC.1: `UPPER(x, lang)` with no literal language).
            if (e instanceof BuiltinError) fail(e.message);
            throw e;
        }
    }

    /** The base type of a single-valued expression, when the type checker is there and knows it. */
    private baseOf(expr: Expression): SqlArg['base'] {
        if (!this.typeChecker) return undefined;
        try {
            const inferred = this.typeChecker.inferType(expr);
            return inferred.ok && inferred.type.kind === 'scalar' && !inferred.type.array ? inferred.type.base : undefined;
        } catch {
            return undefined;
        }
    }

    /** True when the argument has type `CITEXT` (needs the type checker, which the language services supply). */
    private isCitextArg(expr: Expression): boolean {
        if (!this.typeChecker) return false;
        try {
            const inferred = this.typeChecker.inferType(expr);
            return inferred.ok && inferred.type.kind === 'scalar' && !inferred.type.array && inferred.type.base === 'CITEXT';
        } catch {
            return false;
        }
    }

    private aggregateOverSource(builtin: BuiltinSignature, source: CollectionSource, column: string | undefined): string {
        const from = ` FROM ${quoteIdent(this.sqlTable(source.table))} AS ${quoteIdent(source.alias)}`;
        const where = source.predicates.length > 0 ? ` WHERE ${source.predicates.join(' AND ')}` : '';
        const form = builtin.sqlAggregate;
        if (form?.shape === 'exists') {
            return `EXISTS (SELECT 1${from}${where})`;
        }
        if (form?.shape === 'count') {
            return `(SELECT COUNT(${column ?? '*'})${from}${where})`;
        }
        if (form?.shape === 'column') {
            if (!column) fail(`${builtin.name} needs a value to aggregate, e.g. ${builtin.name}(.orders.total)`);
            return `(SELECT ${form.fn}(${column})${from}${where})`;
        }
        if (form?.shape === 'every' || form?.shape === 'some') {
            if (!column) fail(`${builtin.name} needs a boolean column of the collection, e.g. ${builtin.name}(.orders.paid)`);
            // `ALL`: no row is not true (an empty collection is `true`). `ANY`: a row is true. A `null` is not true.
            const test = form.shape === 'every' ? `(${column}) IS NOT TRUE` : `(${column}) IS TRUE`;
            const rows = `SELECT 1${from}${where ? `${where} AND ${test}` : ` WHERE ${test}`}`;
            return form.shape === 'every' ? `NOT EXISTS (${rows})` : `EXISTS (${rows})`;
        }
        fail(`${builtin.name} has no SQL form`);
    }

    /**
     * `collectionSource`, but answering `undefined` when the expression
     * simply isn't a collection (`SUM(.total)` in a grouped query, say).
     * The structural check comes first so that a genuine failure *inside*
     * a real collection — an undeclared foreign key, an unknown column —
     * still surfaces its own reason instead of being flattened into
     * "that isn't a collection".
     */
    private tryCollectionSource(expr: Expression, ctx: Ctx, scopes: SqlScope[]): CollectionSource | undefined {
        if (!this.looksLikeCollection(expr, ctx, scopes)) return undefined;
        return this.collectionSource(expr, ctx, scopes);
    }

    private looksLikeCollection(expr: Expression, ctx: Ctx, scopes: SqlScope[]): boolean {
        if (isTableRef(expr)) return true;
        if (isNamedScope(expr)) return !this.lookupNamed(expr.name, scopes);
        if (isFilterAccess(expr)) return this.looksLikeCollection(expr.receiver, ctx, scopes);
        const field = isCurrentRecord(expr) ? expr.field : isMemberAccess(expr) ? expr.member : undefined;
        if (!field) return false;
        const table = isCurrentRecord(expr) ? this.currentTable(ctx, scopes) : this.staticTable(expr, ctx, scopes);
        if (!table) return false;
        return this.schema.getColumn(table, field)?.type.kind === 'collection';
    }

    /** What `.` ranges over: this statement's innermost scope, or — at the top of a validation rule, where there is none — the caller's record. */
    private currentTable(ctx: Ctx, scopes: SqlScope[]): string | undefined {
        if (scopes.length > 0) return scopes[0].table;
        const resolved = ctx.outer.resolveRecord(0);
        return resolved.found ? resolved.record.table : undefined;
    }

    /** The table a member-access receiver ranges over, as far as the schema alone can tell — enough to spot a collection without compiling anything. */
    private staticTable(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string | undefined {
        if (!isMemberAccess(expr)) return undefined;
        const receiver = expr.receiver;
        if (isCurrentRecord(receiver)) {
            const table = this.currentTable(ctx, scopes);
            if (!table) return undefined;
            if (!receiver.field) return table;
            const column = this.schema.getColumn(table, receiver.field);
            return column && column.type.kind !== 'scalar' ? column.type.table : undefined;
        }
        if (isParentRecord(receiver)) {
            if (scopes.length >= 2) return scopes[1].table;
            const resolved = ctx.outer.resolveRecord(1 - scopes.length);
            return resolved.found ? resolved.record.table : undefined;
        }
        if (isNamedScope(receiver) || isNameRef(receiver)) {
            return this.lookupNamed(receiver.name, scopes)?.table ?? this.schema.getTable(receiver.name)?.name;
        }
        return undefined;
    }

    /** The rows an expression ranges over: a whole table (`#Booking`), a relation field (`.orders`), or either of those filtered (`[...]`). */
    private collectionSource(expr: Expression, ctx: Ctx, scopes: SqlScope[]): CollectionSource {
        if (isNamedScope(expr) && !this.lookupNamed(expr.name, scopes)) {
            return {
                table: this.table(expr.name).name,
                alias: ctx.freshAlias(),
                predicates: []
            };
        }
        if (isTableRef(expr)) {
            return {
                table: this.table(expr.name).name,
                alias: ctx.freshAlias(),
                predicates: []
            };
        }
        if (isFilterAccess(expr) || isTupleAccess(expr)) {
            if (isTupleAccess(expr)) {
                fail('a positional index is only meaningful on a JSON array, which has no SQL form here (spec §3.5)');
            }
            const source = this.collectionSource(expr.receiver, ctx, scopes);
            const inner: SqlScope = {
                alias: source.alias,
                table: source.table,
                named: new Map([[source.alias, { alias: source.alias, table: source.table }]])
            };
            const predicate = this.condition(expr.filter, ctx, [inner, ...scopes]);
            return { ...source, predicates: [...source.predicates, predicate] };
        }
        if (isCurrentRecord(expr) || isMemberAccess(expr)) {
            return this.relationSource(expr, ctx, scopes);
        }
        fail(`"${expr.$type}" is not a collection`);
    }

    /** A to-many relation field (`.orders`): its own table, correlated back to the owning row. */
    private relationSource(expr: Expression, ctx: Ctx, scopes: SqlScope[]): CollectionSource {
        const field = isCurrentRecord(expr) ? expr.field : isMemberAccess(expr) ? expr.member : undefined;
        if (!field) fail('not a relation field');
        const owner = isCurrentRecord(expr)
            ? scopes.length > 0
                ? ({
                      kind: 'scope',
                      alias: scopes[0].alias,
                      table: scopes[0].table
                  } as RowRef)
                : this.outerRow(0, ctx)
            : this.rowRef((expr as { receiver: Expression }).receiver, ctx, scopes);
        if (!owner) fail(`"${field}" has no owning row here`);
        const column = this.columnSchema(this.tableOf(owner), field);
        if (column.type.kind !== 'collection') fail(`"${field}" is not a to-many relation`);
        if (isDirectoryTable(column.type.table)) failCoded('compile.directoryInSql', { part: `.${field}` });
        const foreignKey = column.type.foreignKey;
        if (!foreignKey) {
            fail(
                `the schema does not say which column on "${column.type.table}" links back to "${this.tableOf(owner)}" (set foreignKey on the "${field}" column)`
            );
        }
        const alias = ctx.freshAlias();
        const ownerKey = this.identity(owner);
        return {
            table: column.type.table,
            alias,
            predicates: [`${quoteIdent(alias)}.${quoteIdent(foreignKey)} = ${ownerKey}`],
            link: { column: foreignKey, value: ownerKey }
        };
    }

    // ---- schema lookups ------------------------------------------------

    private table(name: string) {
        const table = this.schema.getTable(name);
        if (!table) fail(`unknown table "${name}"`);
        return table;
    }

    private columnSchema(table: string, field: string): MinabColumnSchema {
        const column = this.schema.getColumn(table, field);
        if (!column) fail(`unknown column "${field}" on table "${table}"`);
        return column;
    }

    /** The table's name in the database. */
    private sqlTable(name: string): string {
        const table = this.table(name);
        return table.sqlName ?? table.name;
    }

    /** The physical name of the column that identifies a row (`primaryKey` is a schema column name, so it goes through `sqlName`). */
    private primaryKey(table: string): string {
        const schema = this.table(table);
        const key = schema.primaryKey;
        if (!key) fail(`the schema does not say which column identifies a row of "${table}" (set primaryKey)`);
        const column = schema.columns.find(c => c.name === key);
        return column?.sqlName ?? key;
    }

    private refForeignKey(table: string, column: MinabColumnSchema): string {
        if (column.type.kind !== 'ref') fail(`"${column.name}" is not a relation`);
        // A user column is read from the directory, not joined (P10, P11).
        if (isDirectoryTable(column.type.table)) failCoded('compile.directoryInSql', { part: `.${column.name}` });
        const foreignKey = column.type.foreignKey;
        if (!foreignKey) {
            fail(`the schema does not say which column on "${table}" holds the "${column.name}" reference (set foreignKey)`);
        }
        return foreignKey;
    }

    private lookupNamed(name: string, scopes: SqlScope[]): NamedEntry | undefined {
        for (const scope of scopes) {
            const entry = scope.named.get(name);
            if (entry) return entry;
        }
        return undefined;
    }

    /** A `JSON` operand as SQL: a value the caller holds is bound as JSON text and cast to `jsonb` (D47). */
    private jsonOperand(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string {
        const compiled = this.expression(expr, ctx, scopes);
        return isBareParam(compiled) ? `${ctx.rebindAsJson(compiled)}::jsonb` : compiled;
    }

    /**
     * A key of a `JSON` value (`.location.lat`), a text key (`.attachment["name"]`) or a position (`.sessions[0]`),
     * as the `jsonb` operator `->` (spec §7.3.1). A JSON `null` answers SQL `NULL`; so do a missing key and a value that is
     * not an object (an array for a position), because `->` gives `NULL` there. `undefined` when `expr` is none of these.
     */
    private jsonKey(expr: Expression, ctx: Ctx, scopes: SqlScope[]): string | undefined {
        let receiver: Expression;
        let key: (() => string) | undefined;
        if (isMemberAccess(expr)) {
            receiver = expr.receiver;
            key = () => `${ctx.bind(expr.member)}::text`;
        } else if (isTupleAccess(expr)) {
            receiver = expr.receiver;
            // A position that is not a whole number is no element (the interpreter reads `array[1.5]` as missing).
            key = () => (Number.isInteger(expr.index) ? `${ctx.bind(expr.index)}::int` : 'NULL::int');
        } else if (isFilterAccess(expr) && (this.baseOf(expr.filter) === 'TEXT' || this.baseOf(expr.filter) === 'CITEXT')) {
            receiver = expr.receiver;
            key = () => `CAST(${this.expression(expr.filter, ctx, scopes)} AS text)`;
        } else {
            return undefined;
        }
        if (this.baseOf(receiver) !== 'JSON') return undefined;
        const value = this.jsonOperand(receiver, ctx, scopes);
        // Postgres reads a scalar as an array of one element, so `-> 0` would answer the scalar: only an array has positions.
        if (isTupleAccess(expr)) return asNullFreeJson(`(CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} -> ${key()} END)`);
        return asNullFreeJson(`${value} -> ${key()}`);
    }

    /**
     * A `JSON` value cast to a scalar. Only the kind that fits converts (a number to `INTEGER` or `DECIMAL`, a boolean to
     * `BOOLEAN`, a text to `TEXT` or `CITEXT`); any other kind fails with SQLSTATE 22P02, which is `eval.castFailed` in
     * both runtimes. A `jsonb` cast would fail with 22023, which a host reports as `data.error`.
     * The failing arm reads the value, so Postgres cannot fold it away while planning, and it goes through `text` so it is valid for every target type.
     */
    private jsonCast(operand: string, target: TypeRef): string {
        const value = asNullFreeJson(operand);
        const kinds: Partial<Record<LogicalTypeBase, string>> = { INTEGER: 'number', DECIMAL: 'number', BOOLEAN: 'boolean', TEXT: 'string', CITEXT: 'string' };
        const kind = kinds[target.base as LogicalTypeBase];
        const type = this.sqlType(target);
        const fails = `CAST(CAST(CAST('cannot cast a JSON ' || jsonb_typeof(${value}) AS integer) AS text) AS ${type})`;
        if (!kind) return `(CASE WHEN ${value} IS NULL THEN NULL ELSE ${fails} END)`;
        const converted = kind === 'string' ? `CAST((${value} #>> '{}') AS ${type})` : `CAST(${value} AS ${type})`;
        return `(CASE WHEN ${value} IS NULL THEN NULL WHEN jsonb_typeof(${value}) = '${kind}' THEN ${converted} ELSE ${fails} END)`;
    }

    private isDecimalToText(expr: CastExpr): boolean {
        if (!this.typeChecker || expr.targetType.array || (expr.targetType.base !== 'TEXT' && expr.targetType.base !== 'CITEXT')) return false;
        try {
            const inferred = this.typeChecker.inferType(expr.value);
            return inferred.ok && inferred.type.kind === 'scalar' && inferred.type.base === 'DECIMAL' && !inferred.type.array;
        } catch {
            return false;
        }
    }

    private sqlType(type: TypeRef): string {
        const base = SQL_TYPES[type.base as LogicalTypeBase];
        if (!base) fail(`unknown type "${type.base}"`);
        return type.array ? `${base}[]` : base;
    }

    private outerScalar(expr: Expression, ctx: Ctx, depth: number): string {
        const resolved = ctx.outer.resolve(expr, depth);
        if (!resolved.found) fail(resolved.reason);
        return ctx.bind(resolved.value);
    }

    private outerRow(frameIndex: number, ctx: Ctx): RowRef {
        const resolved = ctx.outer.resolveRecord(frameIndex);
        if (!resolved.found) fail(resolved.reason);
        return this.heldRow(resolved.record, ctx);
    }

    /** A row the caller holds. Its key is bound the first time the SQL needs it: a read that follows one of its links by the key it holds never does. */
    private heldRow(record: OuterRecord, ctx: Ctx): RowRef {
        let param: string | undefined;
        return {
            kind: 'outer',
            table: record.table,
            get keyExpr() {
                return (param ??= ctx.bind(record.key));
            },
            held: record.held
        };
    }
}

/** A user (`kind: 'user'`) or a set of users in SQL. `bound` says it is a listed part: its id, a missing user, or the ids of a set. */
interface UserOperand {
    kind: 'user' | 'set';
    sql: string;
    bound: 'id' | 'null' | 'ids' | false;
}

/** Per-compilation mutable state: bound parameters and generated aliases. */
class Ctx {
    readonly params: unknown[] = [];
    private aliasCount = 0;
    private groupCount = 0;
    /** True while the next node compiled sits where `NULL` and `FALSE` keep the same rows (see `condition`). */
    truthPosition = false;
    /** Set while a group expression compiles to a fragment (P2): its columns are holes, and a zero divisor gives `NULL`. */
    group?: { column(name: string): string };
    /** The positions (0-based) of parameters that hold a number literal. A fragment writes them as numbers. */
    readonly numeric = new Set<number>();

    constructor(
        readonly outer: OuterResolver,
        clock?: BuiltinClock,
        /** A path assignment (X6): a loop variable that holds a row may start a path. */
        readonly pathRoots = false
    ) {
        // Without a clock (compiling to show the SQL), the system clock in UTC is bound: `NOW()` is never the database's `now()` (D21).
        this.clock = clock ?? { now: new Date(), timeZone: 'UTC' };
    }

    private readonly clock: BuiltinClock;

    /** The run's clock as SQL: each use binds the run's value as a parameter. */
    readonly sqlClock: SqlClock = {
        now: () => `${this.bind(this.clock.now.toISOString())}::timestamptz`,
        zone: () => `${this.bind(this.clock.timeZone)}::text`
    };

    /** The values as the caller gave them, before `sqlParameter`, by position. */
    private readonly raw: unknown[] = [];

    bind(value: unknown, numberLiteral = false): string {
        if (numberLiteral) this.numeric.add(this.params.length);
        this.params.push(sqlParameter(value));
        this.raw.push(value);
        return `$${this.params.length}`;
    }

    /** Makes the bound parameter `$n` hold its value as JSON text, for a `::jsonb` cast. */
    rebindAsJson(param: string): string {
        const i = Number(param.slice(1)) - 1;
        this.params[i] = jsonText(this.raw[i]);
        return param;
    }

    freshGroupAlias(): string {
        return `_g${this.groupCount++}`;
    }

    freshAlias(): string {
        return `_r${this.aliasCount++}`;
    }

    mark(): { params: number; aliases: number } {
        return { params: this.params.length, aliases: this.aliasCount };
    }

    /** Undo the parameters/aliases a speculative compilation consumed, so an abandoned attempt doesn't leave gaps in `$n` numbering. */
    reset(mark: { params: number; aliases: number }): void {
        for (const i of [...this.numeric]) if (i >= mark.params) this.numeric.delete(i);
        this.params.length = mark.params;
        this.raw.length = mark.params;
        this.aliasCount = mark.aliases;
    }
}
