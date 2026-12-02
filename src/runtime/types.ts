/**
 * The public types of the runtime API (ADR 0002, section 3).
 *
 * R2 builds the driving side: `createMinab`, `prepare`, `run`. R3 adds the
 * ports (`ports.ts`): data, write, host functions, clock and events, and the
 * host's declared inputs and functions.
 */

import type { MinabRuleContext, MinabSchema } from '../language/schema.js';
import type { SqlQuery } from '../language/minab-executor.js';
import type { HostFunctionDeclaration, HostInputType } from '../language/host-declarations.js';
import type { StoredFunctionDeclaration, StoredFunctionDiagnostic } from '../language/stored-functions.js';
import type { ClockPort, DataPort, DirectoryPort, EventSink, HostFunctions, WritePort } from './ports.js';
import type { Limits } from './limits.js';
import type { PolicyIr, PolicyReads } from '../policy/compile-ir.js';
import type { PolicyOptions } from '../policy/profile.js';
import type { ProgramKind } from './program-kind.js';

export type { ProgramKind } from './program-kind.js';

/** 0-based line and character, like the language server protocol. */
export interface SourceRange {
    start: { line: number; character: number };
    end: { line: number; character: number };
}

/** How serious a diagnostic is. Only `error` makes a program invalid. */
export type MinabSeverity = 'error' | 'warning' | 'info' | 'hint';

/** A problem found when a program is prepared: a syntax error, a type error, a warning. Hosts map it to an editor marker by `code`. */
export interface MinabDiagnostic {
    severity: MinabSeverity;
    /** A stable code, for example `type.implicitCoercion`. Hosts translate by code. */
    code: string;
    /** English text. */
    message: string;
    range: SourceRange;
    /** The values the message was built from, for example `{ expected: 'INTEGER', actual: 'TEXT' }`. */
    params: Record<string, string | number>;
}

/**
 * The type the host wants back. Shamsine uses the six words. `principal` (a `USER` or a `USERGROUP`) and `route` (what the
 * policy's `route` option says) are for the policy profile (MN.3).
 */
export type ExpectedType = 'text' | 'number' | 'boolean' | 'date' | 'dateTime' | 'list' | 'principal' | 'route' | { minab: string };

/** What a host gives to `createMinab`. Everything except `schema` is optional. */
export interface MinabOptions {
    /** The whole read surface of every program (D29). Give `version` so services can be cached by it. */
    schema: MinabSchema;
    /**
     * Typed functions the host implements (D27), for example `fxRate`. A name needs a
     * lowercase letter. The implementation comes with each run (`RunPorts.hostFunctions`).
     * They run in the interpreter, never in SQL.
     */
    functions?: HostFunctionDeclaration[];
    /**
     * Typed read-only names the host gives to each run (D27), for example
     * `{ currentUser: { id: 'TEXT', roles: 'TEXT[]' }, url: 'JSON' }`. A record of a table of the schema is `'#Order'`
     * (`'#Order?'` may be null), a list of such records is `'#Order[]'`, and a field of an object may be another object,
     * one of these, or `USER`, `USER?`, `USER[]` (flows WFC.4). The values come with each run (`RunInputs.hostInputs`).
     */
    inputs?: Record<string, HostInputType>;
    /**
     * Functions the host stores as Minab source (flows WFC.1), for example `vatOf`. A program calls one by name, like a
     * `fn` it declared at its top. Each must be pure (no table, record, host input, special user, clock, host function
     * or write) and they may not call each other in a cycle. They are checked once, on the first `prepare` or
     * `libraryDiagnostics` call; a function with an error is left out (a call to it is `call.unknownFunction`).
     */
    storedFunctions?: StoredFunctionDeclaration[];
    /** The default rule context of `prepare`. A call can give its own. */
    ruleContext?: MinabRuleContext;
    /**
     * Limits for source and runs (D36). Each one you leave out has its default. A host may raise or
     * lower each one. There is no "unlimited": give a large number instead.
     */
    limits?: Partial<Limits>;
    /** How many service sets to keep, least recently used out. Default 16. */
    serviceCacheSize?: number;
    /**
     * `true`: the host's directory port answers in the browser with no round trip (a fixture), so a program that reads
     * users and groups can stay tier `local`. Default `false`: such a program is tier `data` (P11).
     */
    localDirectory?: boolean;
    /** `development` re-checks the grammar on every parser build and is slow. Default `production`. */
    mode?: 'development' | 'production';
}

/** Options for one `prepare` call. */
export interface PrepareOptions {
    /** Where the program sits: which table `.` means, and whether `$` exists. */
    ruleContext?: MinabRuleContext;
    /**
     * The type of the answer the host needs. A different type is `type.unexpectedResultType`.
     * Leave it out when the program may return anything (a formula field): nothing is
     * checked, and `resultType` still tells the host the type.
     */
    expect?: ExpectedType;
    /**
     * The language version the program was stored with (`LANGUAGE_VERSION` when it was saved).
     * Newer than the runtime: `compat.newerLanguage`. Older: the migrations run first, and the
     * diagnostics then refer to the migrated source. Missing: the current version.
     */
    languageVersion?: number;
    /**
     * `'policy'`: the program is a policy condition, a principal or group expression, or a route body (MN.3, P12). It may use
     * only the policy profile, and `compilePolicy()` turns it into the policy IR. Needs `expect`: `boolean` (a condition),
     * `principal` (a set of users) or `route` (a route body: one parameter `u: USER`, the return type is `policy.route`).
     * The host declares `request`, `resource` and `new` (`policyInputs()`) and the directory functions (`directoryHostFunctions`).
     */
    profile?: 'policy';
    /** What the policy profile needs besides the source: group names, tag keys, routes, `@appUser`. */
    policy?: PolicyOptions;
}

/** Given, never asked: the record under validation, `$`, and the values of the declared host inputs. */
export interface RunInputs {
    /**
     * The record under validation, by column name. A read through a link (`.customer.vip`, `.customer.orders`,
     * `^.customer`) follows the key the record carries in the link's key column (`customer_id`), so a new
     * record, or one with an edited link, is read as it is now. A key the record leaves out is read from the
     * stored row (by primary key); a key that is `null` means the link is empty.
     */
    record?: Record<string, unknown>;
    fieldValue?: unknown;
    /** One value for each declared input. A missing one is the run error `eval.missingInput`. */
    hostInputs?: Record<string, unknown>;
    /**
     * The rows of one group, for a group expression (`ruleContext.groupTable`): plain values by column name.
     * An empty list is a valid group. A group expression run without it is the run error `eval.failed`.
     */
    groupRows?: Record<string, unknown>[];
    /**
     * The user ids of the special users of this run (`@currentUser`), one for each name the host declared:
     * `{ currentUser: 'usr_1', flowStarter: null }`. `null` is allowed for a `USER?`. A name left out is the
     * run error `eval.missingInput` when the program reads it.
     */
    specialUsers?: Record<string, string | null>;
}

/** Asked, never given: what the program needs from outside (ADR 0002, section 4). */
export interface RunPorts {
    /** Without it, a statement fails with `data.noPort`. */
    data?: DataPort;
    /** Needed to apply writes (`writes: 'apply'`). Without it, applying fails with `eval.writesNotSupported`. A dry run needs no port. */
    write?: WritePort;
    hostFunctions?: HostFunctions;
    /** The workspace's users and groups. Without it, a program that reads them fails with `eval.failed`. */
    directory?: DirectoryPort;
    /** Default: the system clock, in UTC. Read once for each run. */
    clock?: ClockPort;
    events?: EventSink;
}

/** Options for one `run` call. */
export interface RunOptions {
    /**
     * Aborts the run. The interpreter checks it between steps, and every port call gets it.
     * An aborted run ends with the error `cancelled`. A signal that is already aborted ends it
     * before any port is called.
     */
    signal?: AbortSignal;
    /** Limits for this run. Each one is the smaller of this value and the host's: a run never raises a limit. */
    limits?: Partial<Limits>;
    /**
     * What a program that writes does (D26). There is no default: a host must choose, and a program
     * that writes with no choice fails with `eval.writeModeMissing` before any port is called.
     * `dry-run`: reads run, writes are collected in `RunResult.writes` and not run.
     * `apply`: all writes of the run run in one transaction of `RunPorts.write`.
     * A program that does not write ignores it.
     */
    writes?: WriteMode;
}

/** How a run treats `INSERT`, `UPDATE` and `DELETE`: collect them (`dry-run`) or run them in one transaction (`apply`). */
export type WriteMode = 'dry-run' | 'apply';

/** One `INSERT`, `UPDATE` or `DELETE` of a run. */
export interface WriteStatement {
    sql: string;
    params: unknown[];
    range?: SourceRange;
    /** Rows the database changed. Only when the run applied the write. */
    rowCount?: number;
}

/** A run error or a compile error. A host maps it by `code`, never by `message`. */
export interface MinabError {
    /** A stable code from the registry, for example `eval.divisionByZero` or `limit.timeout`. */
    code: string;
    /** English text. It never holds SQL. */
    message: string;
    /** Where in the source, when known. */
    range?: SourceRange;
    /** The values the message was built from, for example `{ limit: 100 }`. A driver error gives `{ sqlstate }`. */
    params: Record<string, string | number>;
}

/** What a run used. */
export interface RunStats {
    /** Statements sent to the data port, writes included. */
    statements: number;
    /** Rows read, over all statements. */
    rows: number;
    /** Writes of the run (a run on this side of the wire always sets it). In a dry run `rows` is 0, because nothing ran. */
    writes?: { statements: number; rows: number };
    durationMs: number;
}

/** What `run` answers. It never throws for a failed program: look at `ok`. */
export type RunResult =
    | {
          ok: true;
          value: unknown;
          /** The lines of `LOG` (L7), in order: `label: value`, one line each. At most the `logEntries` limit. */
          logs: string[];
          /** `true` when more entries were logged than the limit allows. The extra ones were dropped. It is not an error. */
          logsTruncated?: boolean;
          /** The mode of the run, and its write statements in order. Empty when the program did not write. */
          writes?: { mode: WriteMode | null; statements: WriteStatement[] };
          stats: RunStats;
      }
    | { ok: false; error: MinabError };

/** What `compile` answers: the program as one SQL statement, or the reason it is not one. */
export type CompileResult = { ok: true; sql: SqlQuery } | { ok: false; error: MinabError };

/** Options of `compilePolicy` (MN.3). */
export interface CompilePolicyOptions {
    /** Needed when the program names a group by `@@Name` (not a system group) or a user or group by a key (`findUser('…')`). */
    directory?: DirectoryPort;
    /** Stops the directory calls. */
    signal?: AbortSignal;
}

/**
 * What `compilePolicy` answers: the IR, what the program reads, and the source with every literal e-mail or phone key of
 * `findUser` replaced by the id it resolved to (P4, `pinnedSource`; the host stores it instead of the typed text), or why
 * there is no IR. A condition is `ir.condition`; a principal or a route body is `ir.principal` (a route body reads its
 * parameter `u` as `{ special: 'currentUser' }`).
 */
export type CompilePolicyResult = { ok: true; ir: PolicyIr; reads: PolicyReads; pinnedSource: string } | { ok: false; error: MinabError };

/** Options of `compileGroupExpression` (P2). */
export interface CompileExpressionOptions {
    /**
     * The host's SQL for one column of the group row, for example `b.v_3` or `(b.price)::numeric`. `name` is a column
     * name of `groupTable` from the schema (never anything else), and Minab puts the answer in parentheses. Minab never
     * writes a table or column name itself. This text is trusted: it goes into the fragment as it is.
     */
    column: (name: string) => string;
}

/**
 * What `compileGroupExpression` answers: one SQL expression for the host's `SELECT … GROUP BY …`, or why there is none.
 * The fragment has no `$n` parameters, no statement, no subquery and no comment. A number answer is `numeric` (exact,
 * never a float, never rounded); a `COUNT(…)` alone is `bigint`. A zero divisor gives `NULL`.
 */
export type CompileExpressionResult = { ok: true; sql: string } | { ok: false; error: MinabError };

/**
 * What a program touches, found before it runs (ADR 0002, section 7).
 * It is conservative: when unsure it says `needsData` and tier `data`.
 * Every list is sorted and has no duplicates.
 */
export interface ProgramAnalysis {
    /** Tables the program can read: `#T`, `FROM T`, joins, relation columns. */
    tables: string[];
    /** First steps of the paths read from the record under validation (`.a`, `.customer.name` gives `customer`). */
    recordFields: string[];
    /** `recordFields` plus the foreign key columns of the relations read. A change to one of these can change the result. */
    dependencies: string[];
    /** The program reads the whole record (`.` or `^` alone), so any field can matter. */
    readsWholeRecord: boolean;
    /** The program reads `$`. */
    readsFieldValue: boolean;
    /** Names the host must give: names that are not a local variable, parameter, alias or loop variable. */
    inputs: string[];
    /**
     * The parts of host inputs the program reads, as sorted, distinct dotted paths written as in the program:
     * `request.amount`, `request.customer.name`, `steps.managerApproval.comment`. The fields a filter reads of the rows of a
     * list count under the list (`items.amount`), a list used whole is its name (`items`), and a key that the program does not
     * write (`steps[.key]`) ends the path in `*` (`steps.*`), so a host never misses a read. A path inside a function of the
     * program counts for the program. `inputs` stays the names only.
     */
    inputReads: string[];
    /** Called names that are not built-ins and not declared in the program. */
    hostFunctions: string[];
    /** Functions declared in the program and called (also through other functions). */
    userFunctions: string[];
    /** Stored functions called (flows WFC.1), directly or through other stored functions, by name, with the host's version. */
    storedFunctions: Array<{ name: string; version: string | number }>;
    /** Built-in functions called. */
    builtins: string[];
    /** The program reads users or groups (`@name`, `@@name`, a user column, a directory host function). It needs the directory port. */
    usesDirectory: boolean;
    /** The program can reach the data port. `false`: a run never calls it. */
    needsData: boolean;
    /** The program has INSERT, UPDATE or DELETE, or assigns to a record path. */
    writes: boolean;
    /** Group expression: the columns of `groupTable` the program reads, in first-use order. Empty for any other program. */
    groupColumns: string[];
    /** Group expression: each aggregate call, in first-use order, with the columns its argument reads. Empty for any other program. */
    aggregates: Array<{ fn: string; columns: string[] }>;
    /** `local`: safe to run in the browser with no data. `data`: needs the server. */
    tier: 'local' | 'data';
}

/** A program that was parsed and checked once. It can run many times, also at the same time. */
export interface PreparedProgram {
    /** Syntax errors, type errors, warnings, and `expect` mismatches. Empty when the program is valid. */
    readonly diagnostics: readonly MinabDiagnostic[];
    /** `false` when any diagnostic is an error. `run` and `compile` then refuse. */
    readonly ok: boolean;
    readonly kind: ProgramKind;
    /** The type of the last expression, for example `BOOLEAN`, when it has one. */
    readonly resultType?: string;
    /** What the program touches, and where it can run. Found at prepare time. */
    readonly analysis: ProgramAnalysis;
    /** Does a change of this record field change the result? Use it to re-run only the rules a change affects. */
    dependsOn(field: string): boolean;
    /** The whole program as one SQL statement, or the reason it is not one. */
    compile(): CompileResult;
    /**
     * A group expression (`ruleContext.groupTable`) as one SQL expression, to put inside the host's own
     * `SELECT … GROUP BY …` (P2). Any other program: `compile.notGroupExpression`.
     */
    compileGroupExpression(options: CompileExpressionOptions): CompileExpressionResult;
    /**
     * A program prepared with `profile: 'policy'` as the policy IR v1 (MN.3). It asks the directory port for the ids of the
     * groups and users the program names by text, so a group or user that does not exist is a compile error
     * (`eval.groupNotFound`, `eval.userNotFound`). Any other program: a `TypeError`.
     */
    compilePolicy(options?: CompilePolicyOptions): Promise<CompilePolicyResult>;
    /**
     * A boolean program over the record (`.` of `options.table`) as one SQL condition for the host's own `WHERE` (flows
     * WFC.1). It reads only the row's own columns, literals, built-ins and stored functions; anything else (a link, a
     * query, a host function, a host input, statements) is refused with `compile.notRowSql`.
     */
    compileRowSql(options: RowSqlOptions): RowSqlResult;
    /** Never throws for a failed program: the answer says `ok: false`. */
    run(inputs?: RunInputs, ports?: RunPorts, options?: RunOptions): Promise<RunResult>;
}

/** Options of `compileRowSql` (flows WFC.1). */
export interface RowSqlOptions {
    /** The table of the row: the `recordTable` of the rule context the program was prepared with. */
    table: string;
    /** The SQL alias of that table in the host's statement. Minab quotes it. */
    alias: string;
    /** The host's statement already has this many parameters: the first one of this condition is `$(paramOffset + 1)`. Default 0. */
    paramOffset?: number;
    /** `NOW()` and `TODAY()` become parameters from this clock. Default: the system clock, in UTC. */
    clock?: ClockPort;
}

/**
 * What `compileRowSql` answers: one SQL boolean for the host's own `WHERE` (column names from the schema's `sqlName`,
 * every value a parameter), or the code of the reason it cannot be one.
 */
export type RowSqlResult = { ok: true; text: string; params: unknown[] } | { ok: false; refused: string; error: MinabError };

/** Numbers about the service cache. Useful in tests and in a health check. */
export interface CacheStats {
    /** Service sets in the cache now. */
    size: number;
    /** Service sets created since the start. */
    created: number;
    /** `prepare` calls that found their service set in the cache. */
    hits: number;
    /** Documents in the shared workspaces. Zero between `prepare` calls. */
    openDocuments: number;
}

/** The runtime a host holds. Make it once with `createMinab`. */
export interface Minab {
    /** Parses and checks. Resolves with diagnostics for a bad program. Rejects only for a bad call. */
    prepare(source: string, options?: PrepareOptions): Promise<PreparedProgram>;
    /**
     * The problems of the stored functions (flows WFC.1), each with the function's name and a range inside its source.
     * Empty when every stored function is clean (or there are none).
     */
    libraryDiagnostics(): Promise<StoredFunctionDiagnostic[]>;
    /** How full the service cache is, and how often it was hit. */
    cacheStats(): CacheStats;
    /** Frees the caches. A disposed runtime throws on use. */
    dispose(): void;
}
