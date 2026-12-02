/**
 * What the host declares to Minab: typed inputs and typed functions (D27).
 *
 * The host gives them once, to `createMinab`. The checker needs the types,
 * so they are part of the language services (and of the service cache key).
 * `resolveHostDeclarations` checks the names and the type words and throws a
 * `HostDeclarationError` with a clear message for the host developer.
 */

import { AstUtils, GrammarAST } from 'langium';
import { MinabGrammar } from './generated/grammar.js';
import { DateError, parseDate, parseInstant, parseTime, normalizeDateTime } from './dates.js';
import {
    groupType,
    GROUP_TABLE,
    USER_TABLE,
    scalarType,
    USERGROUP_TYPE,
    USER_LIST_TYPE,
    userType,
    type LogicalTypeBase,
    type MinabType,
    type ScalarType
} from './minab-types.js';
import { Big, normalizeIn, NumberError } from './values.js';
import { GroupValue, UserGroupValue, UserValue } from './directory-values.js';
import type { ColumnType, MinabColumnSchema, MinabSchema, MinabTableSchema } from './schema.js';

/** A typed host function. A program calls it by name. It runs in the interpreter, never in SQL. */
export interface HostFunctionDeclaration {
    /** Needs a lowercase letter (D10), for example `fxRate`. */
    name: string;
    params: { name: string; type: string }[];
    /**
     * A Minab type word, for example `DECIMAL` or `TEXT[]`. A function may also take and return users and groups:
     * `USER`, `USER?`, `USER[]`, `USERGROUP`, `GROUP`, `GROUP?` and `GROUP[]` (the directory record types).
     */
    returns: string;
    /** `true`: safe to run in the browser. Default `false`: a program using it needs the server. */
    local?: boolean;
    /** A short name for people, shown by the editor in the list and on hover (a route's title, MN.4). */
    title?: string;
    /** One or two sentences for people, shown by the editor next to the signature. */
    description?: string;
}

/**
 * What a host declares for one input (D27, flows WFC.4):
 * - a type word: `TEXT`, `TEXT?`, `TEXT[]` ...;
 * - a record of a table of the schema: `#Order`, or `#Order?` when it may be null;
 * - a list of such records: `#Order[]` (held in memory, never read from the table);
 * - an object of typed fields (`{ id: 'TEXT', roles: 'TEXT[]' }`). A field may be any of these, also another object, up to
 *   `MAX_INPUT_LEVELS` levels, and a field of an object may also be `USER`, `USER?` or `USER[]` (a top-level input never is).
 */
export type HostInputType = string | { [field: string]: HostInputType };

/** How many objects can sit inside each other in one host input: `{ a: { b: { c: { d: 'TEXT' } } } }` is 4. */
export const MAX_INPUT_LEVELS = 4;

/** The host functions and host inputs a host declares to the checker. */
export interface HostDeclarations {
    functions?: readonly HostFunctionDeclaration[];
    inputs?: Readonly<Record<string, HostInputType>>;
}

export interface ResolvedHostFunction {
    name: string;
    params: { name: string; type: MinabType }[];
    returns: MinabType;
    local: boolean;
    title?: string;
    description?: string;
}

export interface ResolvedHost {
    functions: ReadonlyMap<string, ResolvedHostFunction>;
    /**
     * A scalar or array input has a scalar type. An object input has a `record` type over a table in `inputTables`.
     * `#Order` is a `record` over the real table `Order`, and `#Order[]` a `collection` of it.
     */
    inputs: ReadonlyMap<string, MinabType>;
    /**
     * One made-up table for each object (`@request`, and `@request.customer` for an object inside it). Its name starts
     * with `@`, so no program can name it. A column of such a table that is a `ref` or a `collection` is a value the host
     * holds in memory (an object, a record or a list), never a relation to read from SQL.
     */
    inputTables: ReadonlyMap<string, MinabTableSchema>;
    /** Names the declarations for the service cache. */
    key: string;
}

export const EMPTY_HOST: ResolvedHost = { functions: new Map(), inputs: new Map(), inputTables: new Map(), key: '' };

/** Thrown by `createMinab` when a declared host function or input is wrong: a bad name or a bad type word. */
export class HostDeclarationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'HostDeclarationError';
    }
}

const BASES: ReadonlySet<string> = new Set(['TEXT', 'CITEXT', 'INTEGER', 'DECIMAL', 'BOOLEAN', 'DATE', 'TIME', 'DATETIME', 'UUID', 'JSON']);
const TYPE_WORD = /^([A-Z]+)(\?)?(?:(\[\])(\?)?)?$/;
const NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** `TEXT`, `TEXT?`, `TEXT[]`, `TEXT?[]?`: the same words as in a program. */
export function parseTypeWord(word: string): ScalarType | undefined {
    const match = TYPE_WORD.exec(word);
    if (!match || !BASES.has(match[1])) return undefined;
    return scalarType(match[1] as LogicalTypeBase, { nullable: match[2] === '?', array: match[3] === '[]', arrayNullable: match[4] === '?' });
}

/** The words a host function may use for users and groups (the directory record types). */
const DIRECTORY_WORDS: Readonly<Record<string, MinabType>> = {
    USER: userType(false),
    'USER?': userType(true),
    'USER[]': USER_LIST_TYPE,
    USERGROUP: USERGROUP_TYPE,
    GROUP: groupType(false),
    'GROUP?': groupType(true),
    'GROUP[]': { kind: 'collection', table: GROUP_TABLE }
};

/** The type of a host function's parameter or result: a scalar word, or a word for users and groups. */
function functionTypeWord(word: unknown, where: string): MinabType {
    if (typeof word === 'string' && Object.hasOwn(DIRECTORY_WORDS, word)) return DIRECTORY_WORDS[word];
    if (typeof word === 'string' && /^(USER|USERGROUP|GROUP)\b/.test(word)) {
        throw new HostDeclarationError(
            `${where}: "${word}" is not a Minab type. For users and groups use USER, USER?, USER[], USERGROUP (a group is never null), GROUP, GROUP? or GROUP[].`
        );
    }
    return typeWord(word, where);
}

function typeWord(word: unknown, where: string): ScalarType {
    const type = typeof word === 'string' ? parseTypeWord(word) : undefined;
    if (!type) {
        throw new HostDeclarationError(
            `${where}: "${String(word)}" is not a Minab type. Use one of TEXT, CITEXT, INTEGER, DECIMAL, BOOLEAN, DATE, TIME, DATETIME, UUID, JSON, with an optional ? or [].`
        );
    }
    return type;
}

let grammarKeywords: ReadonlySet<string> | undefined;

/**
 * Type words that are keywords of the grammar but still names: the rule `Name` accepts them, so a Minab 1.0 program
 * that has a column, a `let` or a table called `USER` keeps its meaning.
 */
const KEYWORDS_THAT_ARE_NAMES: ReadonlySet<string> = new Set(['USER', 'USERGROUP']);

/** Every word keyword of the grammar that a program cannot use as a name (`from`, `loop`, `FROM`, ...). Taken from the generated grammar, so a new keyword is covered. */
export function keywordsOfGrammar(): ReadonlySet<string> {
    grammarKeywords ??= new Set(
        AstUtils.streamAst(MinabGrammar())
            .filter(GrammarAST.isKeyword)
            .map(k => k.value)
            .filter(word => NAME.test(word) && !KEYWORDS_THAT_ARE_NAMES.has(word))
    );
    return grammarKeywords;
}

/**
 * A host name is read by programs next to built-ins and keywords. It must be a plain
 * identifier with a lowercase letter (D10), so a new built-in can never take it.
 */
function checkName(name: string, kind: string, schema: MinabSchema): void {
    if (!NAME.test(name)) {
        throw new HostDeclarationError(`host ${kind} "${name}": a name starts with a letter or "_" and has only letters, digits and "_".`);
    }
    if (keywordsOfGrammar().has(name)) {
        throw new HostDeclarationError(`host ${kind} "${name}": this is a keyword of the language, so a program cannot use it as a name. Pick another name.`);
    }
    if (!/\p{Ll}/u.test(name)) {
        throw new HostDeclarationError(
            `host ${kind} "${name}": a name needs at least one lowercase letter. ALL-CAPS names are kept for built-in functions (D10). Try "${name.toLowerCase()}".`
        );
    }
    if (schema.tables.some(t => t.name === name)) {
        throw new HostDeclarationError(`host ${kind} "${name}": this is the name of a table in the schema. Pick another name (D11).`);
    }
}

export function resolveHostDeclarations(declarations: HostDeclarations | undefined, schema: MinabSchema): ResolvedHost {
    if (!declarations || (!declarations.functions?.length && Object.keys(declarations.inputs ?? {}).length === 0)) return EMPTY_HOST;

    const functions = new Map<string, ResolvedHostFunction>();
    for (const declaration of declarations.functions ?? []) {
        const name = declaration.name;
        checkName(name, 'function', schema);
        if (functions.has(name)) throw new HostDeclarationError(`host function "${name}" is declared twice.`);
        const seen = new Set<string>();
        const params = declaration.params.map(param => {
            if (seen.has(param.name)) throw new HostDeclarationError(`host function "${name}": the parameter "${param.name}" is declared twice.`);
            seen.add(param.name);
            return { name: param.name, type: functionTypeWord(param.type, `host function "${name}", parameter "${param.name}"`) };
        });
        functions.set(name, {
            name,
            params,
            returns: functionTypeWord(declaration.returns, `host function "${name}", return type`),
            local: declaration.local ?? false,
            ...(declaration.title ? { title: declaration.title } : {}),
            ...(declaration.description ? { description: declaration.description } : {})
        });
    }

    const inputs = new Map<string, MinabType>();
    const inputTables = new Map<string, MinabTableSchema>();
    for (const [name, type] of Object.entries(declarations.inputs ?? {})) {
        checkName(name, 'input', schema);
        if (functions.has(name)) throw new HostDeclarationError(`"${name}" is declared as a host function and as a host input. Use two names.`);
        inputs.set(name, declareInput(name, type, schema, inputTables));
    }

    const parts: unknown[] = [
        [...functions.values()].map(f => [f.name, f.params.map(p => [p.name, p.type]), f.returns, f.local, f.title, f.description]),
        [...inputs].map(([name, type]) => [name, type, inputTables.get(type.kind === 'record' ? type.table : '')?.columns])
    ];
    // The made-up tables of objects inside objects are part of the shape too. A flat object has none, so its key stays as it was.
    const nested = [...inputTables].filter(([table]) => table.includes('.')).map(([table, value]) => [table, value.columns]);
    if (nested.length > 0) parts.push(nested);
    const key = JSON.stringify(parts);
    return { functions, inputs, inputTables, key };
}

/** `#Order`, `#Order?` or `#Order[]`: the table name and what follows it. `undefined` when the word does not start with `#`. */
export function parseTableWord(word: string): { table: string; nullable: boolean; list: boolean } | undefined {
    const match = /^#(.+?)(\?|\[\])?$/s.exec(word);
    return match ? { table: match[1], nullable: match[2] === '?', list: match[2] === '[]' } : undefined;
}

const USER_FIELD_WORDS: ReadonlySet<string> = new Set(['USER', 'USER?', 'USER[]']);

/** One top-level input: a scalar word, `#Table` forms, or an object. A user is never a top-level input. */
function declareInput(name: string, type: HostInputType, schema: MinabSchema, inputTables: Map<string, MinabTableSchema>): MinabType {
    const where = `host input "${name}"`;
    if (typeof type === 'string') {
        const table = parseTableWord(type);
        if (table) {
            requireTable(table.table, schema, where);
            return table.list ? { kind: 'collection', table: table.table } : { kind: 'record', table: table.table, nullable: table.nullable };
        }
        if (USER_FIELD_WORDS.has(type)) {
            throw new HostDeclarationError(
                `${where}: "${type}" cannot be a host input by itself (the special users, like @currentUser, are given by the place). Put it in a field of an object: { by: "${type}" }.`
            );
        }
        return typeWord(type, where);
    }
    return declareObject(name, name, type, 1, schema, inputTables, where);
}

function requireTable(table: string, schema: MinabSchema, where: string): void {
    if (!schema.tables.some(t => t.name === table)) {
        throw new HostDeclarationError(`${where}: "#${table}" is not a table of the schema. Use the name of one of its tables.`);
    }
}

/** An object: one made-up table `@<path>` (`@steps`, `@steps.managerApproval`), and the record type over it. */
function declareObject(
    root: string,
    path: string,
    fields: unknown,
    level: number,
    schema: MinabSchema,
    inputTables: Map<string, MinabTableSchema>,
    where: string
): MinabType {
    if (level > MAX_INPUT_LEVELS) {
        throw new HostDeclarationError(
            `${where}: objects can sit inside each other up to ${MAX_INPUT_LEVELS} levels. Use "JSON" for data with no fixed shape.`
        );
    }
    if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
        throw new HostDeclarationError(`${where}: a type is a type word or an object of fields.`);
    }
    const entries = Object.entries(fields);
    if (entries.length === 0) throw new HostDeclarationError(`${where}: a record needs at least one field.`);
    const columns: MinabColumnSchema[] = entries.map(([field, word]) => {
        const label = path === root ? field : `${path.slice(root.length + 1)}.${field}`;
        return { name: field, type: declareField(root, `${path}.${field}`, word, level, schema, inputTables, `host input "${root}", field "${label}"`) };
    });
    const table = `@${path}`;
    inputTables.set(table, { name: table, columns });
    return { kind: 'record', table };
}

/** The column type of one field of an object. */
function declareField(
    root: string,
    path: string,
    word: unknown,
    level: number,
    schema: MinabSchema,
    inputTables: Map<string, MinabTableSchema>,
    where: string
): ColumnType {
    if (typeof word !== 'string') {
        const object = declareObject(root, path, word, level + 1, schema, inputTables, where);
        return { kind: 'ref', table: (object as { table: string }).table, nullable: false };
    }
    const table = parseTableWord(word);
    if (table) {
        requireTable(table.table, schema, where);
        return table.list ? { kind: 'collection', table: table.table } : { kind: 'ref', table: table.table, nullable: table.nullable };
    }
    // A field of an object can be a user (the directory record types). A set of users, like a `users` column.
    if (word === 'USER' || word === 'USER?') return { kind: 'ref', table: USER_TABLE, nullable: word === 'USER?' };
    if (word === 'USER[]') return { kind: 'collection', table: USER_TABLE };
    return { kind: 'scalar', type: typeWord(word, where) };
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMBER_TEXT = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i;

/** One value (not a list) of a base type, in the form the interpreter keeps. `undefined` when the value is not of that type. */
function hostScalar(value: unknown, base: LogicalTypeBase): unknown {
    try {
        switch (base) {
            case 'TEXT':
            case 'CITEXT':
                return typeof value === 'string' ? value : undefined;
            case 'BOOLEAN':
                return typeof value === 'boolean' ? value : undefined;
            case 'INTEGER':
                if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
                return typeof value === 'bigint' ? normalizeIn(value, 'INTEGER') : undefined;
            case 'DECIMAL':
                // A number stays a number (the interpreter reads it as an exact value). Text and `bigint` become a `Big`.
                if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
                if (value instanceof Big) return value;
                if (typeof value === 'bigint' || (typeof value === 'string' && NUMBER_TEXT.test(value))) return normalizeIn(value, 'DECIMAL');
                return undefined;
            case 'DATE':
                parseDate(value);
                return value;
            case 'TIME':
                parseTime(value);
                return value;
            case 'DATETIME':
                parseInstant(value);
                return normalizeDateTime(value);
            case 'UUID':
                return typeof value === 'string' && UUID_TEXT.test(value) ? value : undefined;
            case 'JSON':
                return value;
        }
    } catch (error) {
        if (error instanceof DateError || error instanceof NumberError) return undefined;
        throw error;
    }
}

/**
 * Checks the result of a host function against its declared type (ADR 0002 section 4.3): the base type, and
 * whether `null` is allowed (for a list: the list and each item). `undefined` counts as `null`.
 * It gives the value in the form the interpreter keeps, or `{ ok: false }` when the value is not of the type.
 */
export function checkHostResult(value: unknown, type: MinabType): { ok: true; value: unknown } | { ok: false } {
    if (type.kind !== 'scalar') return checkDirectoryResult(value, type);
    if (value === undefined || value === null) return (type.array ? type.arrayNullable : type.nullable) ? { ok: true, value: null } : { ok: false };
    if (!type.array) {
        const checked = hostScalar(value, type.base);
        return checked === undefined ? { ok: false } : { ok: true, value: checked };
    }
    if (!Array.isArray(value)) return { ok: false };
    const items: unknown[] = [];
    for (const item of value) {
        if (item === undefined || item === null) {
            if (!type.nullable) return { ok: false };
            items.push(null);
            continue;
        }
        const checked = hostScalar(item, type.base);
        if (checked === undefined) return { ok: false };
        items.push(checked);
    }
    return { ok: true, value: items };
}

/** A user id text is a user; a list of id texts is a set. The other values come from the directory host functions. */
const asUser = (value: unknown): UserValue | undefined =>
    value instanceof UserValue ? value : typeof value === 'string' && value !== '' ? new UserValue(value) : undefined;

/** The result of a host function that returns users or groups (MN.2). Anything that is not one of these values is refused. */
function checkDirectoryResult(value: unknown, type: MinabType): { ok: true; value: unknown } | { ok: false } {
    if (type.kind === 'record') {
        if (value === undefined || value === null) return type.nullable ? { ok: true, value: null } : { ok: false };
        const found = type.table === USER_TABLE ? asUser(value) : value instanceof GroupValue ? value : undefined;
        return found ? { ok: true, value: found } : { ok: false };
    }
    if (type.kind !== 'collection') return { ok: false };
    if (type.table === GROUP_TABLE) return Array.isArray(value) && value.every(item => item instanceof GroupValue) ? { ok: true, value } : { ok: false };
    if (type.table !== USER_TABLE) return { ok: false };
    if (type.list) {
        const users = Array.isArray(value) ? value.map(asUser) : [];
        return Array.isArray(value) && users.every(user => user) ? { ok: true, value: users } : { ok: false };
    }
    if (value instanceof UserGroupValue) return { ok: true, value };
    const users = Array.isArray(value) ? value.map(asUser) : [];
    return Array.isArray(value) && users.every(user => user)
        ? { ok: true, value: new UserGroupValue({ op: 'ids', ids: users.map(user => user!.id) }) }
        : { ok: false };
}
