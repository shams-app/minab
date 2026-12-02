/**
 * Program analysis (ADR 0002, section 7): what a prepared program touches,
 * found from the AST before it runs. It reads the AST and the schema only. It
 * never runs the program and never changes the interpreter.
 *
 * The rule is conservative. When the analysis cannot be sure that a program
 * needs no data, it says `needsData` and tier `data`. A wrong `data` costs a
 * network call. A wrong `local` would give a wrong answer. See the README.
 */

import { AstUtils, type AstNode } from 'langium';
import {
    isAssignmentStatement,
    isBinaryExpression,
    isCallExpression,
    isCurrentRecord,
    isDeleteStatement,
    isFieldValue,
    isFilterAccess,
    isGroupRef,
    isFunctionDecl,
    isInsertStatement,
    isJoinClause,
    isJsonProperty,
    isLoopStatement,
    isMemberAccess,
    isNamedScope,
    isNameRef,
    isParentRecord,
    isQuery,
    isSpecialUserRef,
    isStringLiteral,
    isSubquery,
    isTableRef,
    isTupleAccess,
    isUpdateStatement,
    isVariableDecl,
    type FunctionDecl,
    type Model,
    type Query
} from '../language/generated/ast.js';
import { getBuiltin, isBuiltinName } from '../language/minab-builtins.js';
import { isDirectoryTable } from '../language/minab-types.js';
import type { SchemaProvider } from '../language/schema.js';
import type { ProgramAnalysis } from './types.js';

export interface AnalyzeOptions {
    /** The program is a group expression over the rows of this table (P1): `.Column` is a column of the group. */
    groupTable?: string;
    /** Host functions marked `local`: they run in the browser and need no data. */
    localHostFunctions?: ReadonlySet<string>;
    /** The directory port answers with no round trip: reading users and groups does not make a program tier `data`. */
    localDirectory?: boolean;
}

/** Where names and `.` point at one place in the program. */
interface Scope {
    /** The table `.` reads from, when known. */
    table: string | undefined;
    /** True for the record under validation, false for a row (a query, a filter). */
    record: boolean;
    /** The scope `^` points at. */
    outer: Scope | undefined;
    /** Local names (variables, parameters, loop variables) and table aliases (name → table). */
    names: Map<string, string | undefined>;
    /** A function body does not see the caller's local names. */
    barrier?: boolean;
    /** `.` is a row of this list that a host input holds (`items[...]`): its fields are reads of the host input. */
    rows?: HostChain;
}

/** A chain that starts at a host input (`request.customer.name`, `items[.amount > 1].id`): where it is, and what it holds. */
interface HostChain {
    /** The name and the keys down to here. */
    path: string[];
    /** A key that is not written in the program was read (`steps[.key]`): the path ends in `*`. */
    star: boolean;
    kind: 'record' | 'list' | 'json' | 'other';
    /** The table of a record, or of the rows of a list. */
    table?: string;
}

function lookup(scope: Scope | undefined, name: string): { found: boolean; table?: string } {
    for (let s = scope; s; s = s.outer) {
        if (s.names.has(name)) return { found: true, table: s.names.get(name) };
        if (s.barrier) break;
    }
    return { found: false };
}

class Analyzer {
    readonly tables = new Set<string>();
    readonly recordFields = new Set<string>();
    readonly foreignKeys = new Set<string>();
    readonly inputs = new Set<string>();
    /** WFC.4: the dotted paths read from host inputs, as written (`request.customer.name`), `*` for a key that is not written. */
    readonly inputReads = new Set<string>();
    /** The inner parts of a chain that was counted as one read at its outer end. */
    private readonly chainParts = new WeakSet<AstNode>();
    readonly hostFunctions = new Set<string>();
    readonly userFunctions = new Set<string>();
    /** Flows WFC.1: the stored functions called, directly or through other stored functions, with their versions. */
    readonly storedFunctions = new Map<string, string | number>();
    readonly builtins = new Set<string>();
    /** Group expression (P1): the columns of the group table that are read, and the aggregate calls. */
    readonly groupColumns = new Set<string>();
    readonly aggregates: Array<{ fn: string; columns: Set<string> }> = [];
    private readonly openAggregates: Array<{ fn: string; columns: Set<string> }> = [];
    readsFieldValue = false;
    readsWholeRecord = false;
    needsData = false;
    usesDirectory = false;
    /** Above zero while the two sides of an id-only comparison are visited (`.assignee == @currentUser`). */
    private idOnly = 0;
    writes = false;

    private readonly declared = new Map<string, FunctionDecl>();
    private readonly active = new Set<string>();

    constructor(
        private readonly schema: SchemaProvider,
        private readonly options: AnalyzeOptions
    ) {}

    run(model: Model, recordTable: string | undefined): void {
        for (const d of model.declarations) if (isFunctionDecl(d)) this.declared.set(d.name, d);
        const root: Scope = { table: recordTable, record: true, outer: undefined, names: new Map() };
        for (const d of model.declarations) if (!isFunctionDecl(d)) this.visit(d, root);
        if (model.tail) this.visit(model.tail, root);
    }

    private table(name: string): string {
        const found = this.schema.getTable(name)?.name ?? name;
        this.tables.add(found);
        return found;
    }

    /** A relation column reads another table: the program needs data. `host`: the record comes from a host input, not from `.`. */
    private relation(table: string | undefined, field: string, host = false): string | undefined {
        if (!table) return undefined;
        const column = this.schema.getColumn(table, field);
        if (!column || column.type.kind === 'scalar') return undefined;
        // A user column reads the directory, not a table (P10).
        if (isDirectoryTable(column.type.table)) {
            this.directory();
            return undefined;
        }
        // A field of a host object holds what the host gave: it reads no table, so it needs no data (WFC.4).
        if (this.schema.isInputTable(table)) return column.type.table;
        this.needsData = true;
        // A host input is not a field of `.`: its links add no foreign key to what a change of the record can touch.
        if (!host && column.type.kind === 'ref' && column.type.foreignKey) this.foreignKeys.add(column.type.foreignKey);
        return this.table(column.type.table);
    }

    /** The program reads users or groups: it needs the directory port (P11). */
    private directory(): void {
        // A user that is only compared by its id (see `idKind`) never asks the port.
        if (this.idOnly > 0) return;
        this.usesDirectory = true;
        if (!this.options.localDirectory) this.needsData = true;
    }

    /** A field of the record under validation, or of a row. */
    private field(scope: Scope | undefined, field: string): void {
        if (!scope) {
            this.needsData = true;
            return;
        }
        if (scope.record && this.options.groupTable !== undefined) {
            this.groupColumns.add(field);
            for (const open of this.openAggregates) open.columns.add(field);
        } else if (scope.record) {
            this.recordFields.add(field);
            if (!scope.table) this.needsData = true;
        }
        this.relation(scope.table, field, scope.rows !== undefined);
    }

    /** What a host input is, as the start of a chain. */
    private hostStart(name: string): HostChain | undefined {
        const type = this.schema.getHostInput(name);
        if (!type) return undefined;
        if (type.kind === 'record') return { path: [name], star: false, kind: 'record', table: type.table };
        if (type.kind === 'collection') return { path: [name], star: false, kind: 'list', table: type.table };
        return { path: [name], star: false, kind: type.kind === 'scalar' && type.base === 'JSON' && !type.array ? 'json' : 'other' };
    }

    /** One `.member` step of a chain. */
    private hostMember(base: HostChain, member: string): HostChain {
        if (base.star) return base;
        const path = [...base.path, member];
        if (base.kind === 'json') return { path, star: false, kind: 'json' };
        const column = base.table ? this.schema.getColumn(base.table, member) : undefined;
        if (!column) return { path, star: false, kind: 'other' };
        if (column.type.kind === 'scalar') {
            const type = column.type.type;
            return { path, star: false, kind: type.base === 'JSON' && !type.array ? 'json' : 'other' };
        }
        if (isDirectoryTable(column.type.table)) return { path, star: false, kind: 'other' };
        return { path, star: false, kind: column.type.kind === 'ref' ? 'record' : 'list', table: column.type.table };
    }

    /** The chain a node continues, when it starts at a host input (or at a row of a host list), else `undefined`. */
    private hostChain(node: AstNode, scope: Scope): HostChain | undefined {
        if (isNameRef(node)) return lookup(scope, node.name).found ? undefined : this.hostStart(node.name);
        if (isCurrentRecord(node)) {
            const rows = scope.rows;
            if (!rows) return undefined;
            const row: HostChain = { ...rows, kind: 'record' };
            return node.field ? this.hostMember(row, node.field) : row;
        }
        if (isMemberAccess(node)) {
            const base = this.hostChain(node.receiver, scope);
            return base && this.hostMember(base, node.member);
        }
        if (isFilterAccess(node)) {
            const base = this.hostChain(node.receiver, scope);
            if (!base || base.kind === 'list') return base;
            // `value["key"]` reads a key that is written; any other bracket on a value that is not a list reads a key that is not.
            return isStringLiteral(node.filter) ? this.hostMember(base, node.filter.value) : { ...base, star: true };
        }
        if (isTupleAccess(node)) {
            const base = this.hostChain(node.receiver, scope);
            return base?.kind === 'list' ? { ...base, kind: 'record' } : base;
        }
        return undefined;
    }

    /** A chain that starts at a host input is one read, counted where it ends. */
    private readChain(node: AstNode, scope: Scope): void {
        if (this.chainParts.has(node)) return;
        const chain = this.hostChain(node, scope);
        if (!chain) return;
        this.inputReads.add(chain.path.join('.') + (chain.star ? '.*' : ''));
        let part: AstNode | undefined = node;
        while (part && (isMemberAccess(part) || isFilterAccess(part) || isTupleAccess(part))) {
            part = part.receiver;
            this.chainParts.add(part);
        }
    }

    /** The table a receiver's rows come from, when it can be told from the tree. */
    private tableOf(expr: AstNode, scope: Scope): string | undefined {
        if (isCurrentRecord(expr)) {
            if (!expr.field) return scope.table;
            const column = scope.table ? this.schema.getColumn(scope.table, expr.field) : undefined;
            return column && column.type.kind !== 'scalar' ? column.type.table : undefined;
        }
        if (isParentRecord(expr)) return scope.outer?.table;
        if (isNamedScope(expr) || isTableRef(expr)) return this.schema.getTable(expr.name)?.name ?? expr.name;
        if (isNameRef(expr)) {
            const local = lookup(scope, expr.name);
            if (local.found) return local.table;
            const input = this.schema.getHostInput(expr.name);
            return input?.kind === 'record' || input?.kind === 'collection' ? input.table : undefined;
        }
        if (isFilterAccess(expr)) return this.tableOf(expr.receiver, scope);
        if (isMemberAccess(expr)) {
            const table = this.tableOf(expr.receiver, scope);
            const column = table ? this.schema.getColumn(table, expr.member) : undefined;
            return column && column.type.kind !== 'scalar' ? column.type.table : undefined;
        }
        return undefined;
    }

    /**
     * Is the node a user (`user`) or a set of users (`users`) that is known by its id alone: a special user (`@currentUser`)
     * or a user column of the record under validation (`.assignee`, `.watchers`)? Anything else (`.email` of a user, `@@name`,
     * a function result) needs the directory.
     */
    private idKind(node: AstNode, scope: Scope): 'user' | 'users' | undefined {
        if (isSpecialUserRef(node)) return 'user';
        if (!isCurrentRecord(node) || !node.field || !scope.record || !scope.table) return undefined;
        const column = this.schema.getColumn(scope.table, node.field);
        if (!column || column.type.kind === 'scalar' || !isDirectoryTable(column.type.table)) return undefined;
        return column.type.kind === 'ref' ? 'user' : 'users';
    }

    /** `user == user`, `user != user` and `user IN users` compare ids, so they run with no directory (P11). */
    private isIdComparison(node: AstNode, scope: Scope): boolean {
        if (!isBinaryExpression(node)) return false;
        const left = this.idKind(node.left, scope);
        const right = this.idKind(node.right, scope);
        if (node.operator === '==' || node.operator === '!=') return left === 'user' && right === 'user';
        return node.operator === 'IN' && left === 'user' && right === 'users';
    }

    private children(node: AstNode, scope: Scope): void {
        for (const child of AstUtils.streamContents(node)) this.visit(child, scope);
    }

    private visit(node: AstNode, scope: Scope): void {
        if (isNameRef(node) || isMemberAccess(node) || isFilterAccess(node) || isTupleAccess(node) || isCurrentRecord(node)) this.readChain(node, scope);
        if (isCurrentRecord(node)) {
            if (node.field) this.field(scope, node.field);
            else if (scope.record) this.readsWholeRecord = true;
            return;
        }
        if (isParentRecord(node)) {
            if (!scope.outer) this.needsData = true;
            else if (scope.outer.record) this.readsWholeRecord = true;
            return;
        }
        if (isFieldValue(node)) {
            this.readsFieldValue = true;
            return;
        }
        if (this.isIdComparison(node, scope)) {
            this.idOnly++;
            this.children(node, scope);
            this.idOnly--;
            return;
        }
        if (isSpecialUserRef(node) || isGroupRef(node)) {
            this.directory();
            return;
        }
        if (isNamedScope(node) || isTableRef(node)) {
            this.needsData = true;
            this.table(node.name);
            return;
        }
        if (isNameRef(node)) {
            if (!lookup(scope, node.name).found) this.inputs.add(node.name);
            return;
        }
        if (isJsonProperty(node)) {
            if (node.value) this.visit(node.value, scope);
            else if (!lookup(scope, node.key).found) {
                this.inputs.add(node.key);
                this.inputReads.add(node.key);
            }
            return;
        }
        if (isMemberAccess(node)) {
            const receiver = node.receiver;
            if (isCurrentRecord(receiver) && !receiver.field) this.field(scope, node.member);
            else if (isParentRecord(receiver)) this.field(scope.outer, node.member);
            else {
                this.visit(receiver, scope);
                this.relation(this.tableOf(receiver, scope), node.member, this.hostChain(receiver, scope) !== undefined);
            }
            return;
        }
        if (isFilterAccess(node)) {
            this.visit(node.receiver, scope);
            const chain = this.hostChain(node.receiver, scope);
            const row: Scope = {
                table: this.tableOf(node.receiver, scope),
                record: false,
                outer: scope,
                names: new Map(),
                rows: chain?.kind === 'list' ? chain : undefined
            };
            this.visit(node.filter, row);
            return;
        }
        if (isTupleAccess(node)) {
            this.visit(node.receiver, scope);
            return;
        }
        if (isCallExpression(node)) {
            this.call(node, scope);
            return;
        }
        if (isQuery(node)) {
            this.query(node, scope);
            return;
        }
        if (isSubquery(node)) {
            this.visit(node.query, scope);
            return;
        }
        if (isVariableDecl(node)) {
            if (node.value) this.visit(node.value, scope);
            scope.names.set(node.name, undefined);
            return;
        }
        if (isAssignmentStatement(node)) {
            let root: AstNode = node.target;
            while (isMemberAccess(root) || isTupleAccess(root) || isFilterAccess(root)) root = root.receiver;
            if (!(isNameRef(root) && lookup(scope, root.name).found)) this.writes = true;
            if (node.operator !== '=') this.visit(node.target, scope);
            this.visit(node.value, scope);
            return;
        }
        if (isInsertStatement(node)) {
            this.writes = true;
            this.needsData = true;
            this.visit(node.target, scope);
            this.visit(node.payload, scope);
            return;
        }
        if (isDeleteStatement(node) || isUpdateStatement(node)) {
            this.writes = true;
            this.needsData = true;
            this.visit(node.target, scope);
            const row: Scope = { table: this.tableOf(node.target, scope), record: false, outer: scope, names: new Map() };
            for (const child of AstUtils.streamContents(node)) if (child !== node.target) this.visit(child, row);
            return;
        }
        if (isLoopStatement(node)) {
            if (node.variable) scope.names.set(node.variable, undefined);
            this.children(node, scope);
            return;
        }
        this.children(node, scope);
    }

    private call(node: AstNode & { callee: AstNode; args: AstNode[] }, scope: Scope): void {
        const callee = node.callee;
        if (!isNameRef(callee)) {
            this.needsData = true;
            this.children(node, scope);
            return;
        }
        const name = callee.name;
        const aggregate =
            this.options.groupTable !== undefined && isBuiltinName(name) && getBuiltin(name)?.kind !== 'scalar'
                ? { fn: name, columns: new Set<string>() }
                : undefined;
        if (aggregate) {
            this.aggregates.push(aggregate);
            this.openAggregates.push(aggregate);
        }
        for (const arg of node.args) this.visit(arg, scope);
        if (aggregate) this.openAggregates.pop();
        if (isBuiltinName(name)) {
            this.builtins.add(name);
            return;
        }
        const declaration = this.declared.get(name);
        if (declaration) {
            this.userFunctions.add(name);
            // A call inside its own body adds nothing new.
            if (this.active.has(name)) return;
            this.active.add(name);
            const names = new Map<string, string | undefined>();
            for (const param of declaration.params) names.set(param.name, undefined);
            const inner: Scope = { table: scope.table, record: scope.record, outer: scope.outer, names, barrier: true };
            for (const statement of declaration.body) this.visit(statement, inner);
            if (declaration.tail) this.visit(declaration.tail, inner);
            this.active.delete(name);
            return;
        }
        const stored = this.schema.getStoredFunction(name);
        if (stored) {
            this.storedFunctions.set(name, this.schema.storedLibrary().version(name) ?? '');
            // A stored function is pure (its library check says so) and has no cycle: its body only adds what it calls.
            if (this.active.has(name)) return;
            this.active.add(name);
            const names = new Map<string, string | undefined>();
            for (const param of stored.params) names.set(param.name, undefined);
            const inner: Scope = { table: undefined, record: false, outer: undefined, names, barrier: true };
            for (const statement of stored.body) this.visit(statement, inner);
            if (stored.tail) this.visit(stored.tail, inner);
            this.active.delete(name);
            return;
        }
        this.hostFunctions.add(name);
        const declared = this.schema.getHostFunction(name);
        if (
            declared &&
            [declared.returns, ...declared.params.map(p => p.type)].some(
                type => (type.kind === 'record' || type.kind === 'collection') && isDirectoryTable(type.table)
            )
        )
            this.directory();
        if (!this.options.localHostFunctions?.has(name)) this.needsData = true;
    }

    private query(query: Query, outer: Scope): void {
        this.needsData = true;
        const source = query.source;
        this.visit(source, outer);
        const table = this.tableOf(source, outer);
        const names = new Map<string, string | undefined>();
        if (query.alias) names.set(query.alias, table);
        const scope: Scope = { table, record: false, outer, names };
        for (const child of AstUtils.streamContents(query)) {
            if (child === source) continue;
            if (isJoinClause(child)) names.set(child.alias, this.table(child.source));
        }
        for (const child of AstUtils.streamContents(query)) {
            if (child !== source) this.visit(child, scope);
        }
    }
}

const sorted = (set: Set<string>): string[] => [...set].sort();

/** The answer when nothing can be proved: needs data, may write. */
export function conservativeAnalysis(): ProgramAnalysis {
    return {
        groupColumns: [],
        aggregates: [],
        tables: [],
        recordFields: [],
        dependencies: [],
        readsWholeRecord: true,
        readsFieldValue: true,
        inputs: [],
        inputReads: [],
        hostFunctions: [],
        userFunctions: [],
        storedFunctions: [],
        builtins: [],
        usesDirectory: true,
        needsData: true,
        writes: true,
        tier: 'data'
    };
}

export function analyzeProgram(model: Model, schema: SchemaProvider, recordTable: string | undefined, options: AnalyzeOptions = {}): ProgramAnalysis {
    try {
        const analyzer = new Analyzer(schema, options);
        analyzer.run(model, options.groupTable ?? recordTable);
        const recordFields = sorted(analyzer.recordFields);
        const groupColumns = [...analyzer.groupColumns];
        return {
            groupColumns,
            aggregates: analyzer.aggregates.map(a => ({ fn: a.fn, columns: [...a.columns] })),
            tables: sorted(analyzer.tables),
            recordFields,
            dependencies: sorted(new Set([...recordFields, ...groupColumns, ...analyzer.foreignKeys])),
            readsWholeRecord: analyzer.readsWholeRecord,
            readsFieldValue: analyzer.readsFieldValue,
            inputs: sorted(analyzer.inputs),
            inputReads: sorted(analyzer.inputReads),
            hostFunctions: sorted(analyzer.hostFunctions),
            userFunctions: sorted(analyzer.userFunctions),
            storedFunctions: [...analyzer.storedFunctions]
                .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                .map(([name, version]) => ({ name, version })),
            builtins: sorted(analyzer.builtins),
            usesDirectory: analyzer.usesDirectory,
            needsData: analyzer.needsData,
            writes: analyzer.writes,
            tier: analyzer.needsData || analyzer.writes ? 'data' : 'local'
        };
    } catch {
        // An odd tree: say the safe thing.
        return conservativeAnalysis();
    }
}

/** Does a change of this record field change the result? Always true when the program reads the whole record. */
export function dependsOnField(analysis: ProgramAnalysis, field: string): boolean {
    return analysis.readsWholeRecord || analysis.dependencies.includes(field);
}
