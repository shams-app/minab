/**
 * Stored functions (flows plan WFC.1): functions the host keeps outside a program and gives to
 * `createMinab` as source text. A program calls one by name, like a `fn` it declared at its top.
 *
 * How it works:
 *  - Each declaration is written as a `fn` (`fn name(p: T): R {` + its source + `}`) and parsed
 *    alone first, so a syntax error in one function never spills into another.
 *  - The functions that parse are put into one document, the **library**, and checked there with
 *    the ordinary checker: a call between two stored functions is a call between two `fn` of one
 *    file. Then the library rules of this file run: names (`function.nameTaken`), purity
 *    (`function.notPure`) and cycles (`function.recursive`).
 *  - A function with an error is left out, and the rest is checked again (a call to a left-out
 *    function is then `call.unknownFunction`), until the library is clean. Programs see only the
 *    clean functions.
 *  - The checker, the interpreter, the SQL compiler and the analysis look a name up in the program
 *    first, then in the library (`SchemaProvider.getStoredFunction`).
 *
 * Diagnostics and run errors give ranges inside the function's own source (line 0 is its first line).
 */

import { AstUtils, URI, type AstNode, type LangiumDocument } from 'langium';
import type { LangiumSharedServices } from 'langium/lsp';
import type { Diagnostic } from 'vscode-languageserver-types';
import { coded, type DiagnosticCode } from './diagnostics/codes.js';
import {
    isAssignmentStatement,
    isCallExpression,
    isCurrentRecord,
    isDeleteStatement,
    isFieldValue,
    isFilterAccess,
    isFunctionDecl,
    isGroupKeyRef,
    isGroupRef,
    isInsertStatement,
    isMemberAccess,
    isNamedScope,
    isNameRef,
    isParentRecord,
    isQuery,
    isSpecialUserRef,
    isSubquery,
    isTableRef,
    isTupleAccess,
    isUpdateStatement,
    type FunctionDecl,
    type Model
} from './generated/ast.js';
import { HostDeclarationError, keywordsOfGrammar, parseTypeWord, type ResolvedHost } from './host-declarations.js';
import type { MinabServices } from './minab-module.js';

/** A function the host stores, given to `createMinab` (`storedFunctions`). */
export interface StoredFunctionDeclaration {
    /** Needs a lowercase letter, like a `fn` (D10), for example `vatOf`. */
    name: string;
    /** Scalar type words, the same as in a program: `TEXT`, `DECIMAL?`, `INTEGER[]`. */
    params: { name: string; type: string }[];
    /** A scalar type word. The body's result must have this type. */
    returns: string;
    /**
     * The body, written like the body of a `fn` between `{` and `}`: `let` lines, then the result
     * expression. There is no `return`.
     */
    source: string;
    /** The host's version of the function. `analysis.storedFunctions` names it. */
    version: string | number;
    /** A short name for people. */
    title?: string;
}

/** A problem in one stored function. `range` is inside the function's `source`. */
export interface StoredFunctionDiagnostic {
    /** The name of the function. */
    function: string;
    severity: 'error' | 'warning' | 'info' | 'hint';
    code: string;
    message: string;
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
    params: Record<string, string | number>;
}

/** What a body may not read, for `function.notPure`. */
export type ImpureRead = 'table' | 'record' | 'hostInput' | 'specialUser' | 'clock' | 'hostFunction' | 'write';

/** Built-ins that read the run's clock. */
const CLOCK_BUILTINS: ReadonlySet<string> = new Set(['NOW', 'TODAY']);

const NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const EMPTY = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
const SEVERITIES = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' } as const;

/** The clean functions a program can call. */
export class StoredLibrary {
    private readonly byName = new Map<string, { decl: FunctionDecl; declaration: StoredFunctionDeclaration; bodyLine: number }>();
    private readonly decls = new WeakSet<AstNode>();

    /** An empty library: no stored functions. */
    static readonly EMPTY = new StoredLibrary();

    add(decl: FunctionDecl, declaration: StoredFunctionDeclaration, bodyLine: number): void {
        this.byName.set(decl.name, { decl, declaration, bodyLine });
        this.decls.add(decl);
    }

    get(name: string): FunctionDecl | undefined {
        return this.byName.get(name)?.decl;
    }

    version(name: string): string | number | undefined {
        return this.byName.get(name)?.declaration.version;
    }

    names(): string[] {
        return [...this.byName.keys()];
    }

    get size(): number {
        return this.byName.size;
    }

    /** Is this `fn` one of the library's? */
    isStored(decl: AstNode): boolean {
        return this.decls.has(decl);
    }

    /** A range of the library document, as a range inside the function's own source. */
    toSourceRange(name: string, range: StoredFunctionDiagnostic['range']): StoredFunctionDiagnostic['range'] {
        const entry = this.byName.get(name);
        if (!entry) return range;
        return shift(range, entry.bodyLine);
    }
}

function shift(range: StoredFunctionDiagnostic['range'], bodyLine: number): StoredFunctionDiagnostic['range'] {
    if (range.start.line < bodyLine) return EMPTY;
    return {
        start: { line: range.start.line - bodyLine, character: range.start.character },
        end: { line: Math.max(range.end.line - bodyLine, 0), character: range.end.character }
    };
}

/**
 * Checks what a host developer gets wrong: a name that cannot be a name, a type word that is not a
 * Minab type, a parameter twice, a missing source or version. Throws a `HostDeclarationError`.
 * Everything that a person who writes a function can get wrong is a diagnostic instead.
 */
export function checkStoredDeclarations(declarations: readonly StoredFunctionDeclaration[]): void {
    for (const declaration of declarations) {
        const name = declaration?.name;
        if (typeof name !== 'string' || !NAME.test(name)) {
            throw new HostDeclarationError(`stored function "${String(name)}": a name starts with a letter or "_" and has only letters, digits and "_".`);
        }
        if (keywordsOfGrammar().has(name)) {
            throw new HostDeclarationError(`stored function "${name}": this is a keyword of the language, so a program cannot use it as a name.`);
        }
        if (typeof declaration.source !== 'string') throw new HostDeclarationError(`stored function "${name}": source must be a string.`);
        if (typeof declaration.version !== 'string' && typeof declaration.version !== 'number') {
            throw new HostDeclarationError(`stored function "${name}": version must be a string or a number.`);
        }
        if (!Array.isArray(declaration.params)) throw new HostDeclarationError(`stored function "${name}": params must be a list.`);
        const seen = new Set<string>();
        for (const param of declaration.params) {
            if (typeof param?.name !== 'string' || !NAME.test(param.name) || keywordsOfGrammar().has(param.name)) {
                throw new HostDeclarationError(`stored function "${name}": the parameter name "${String(param?.name)}" is not a valid name.`);
            }
            if (seen.has(param.name)) throw new HostDeclarationError(`stored function "${name}": the parameter "${param.name}" is declared twice.`);
            seen.add(param.name);
            typeWordOf(param.type, `stored function "${name}", parameter "${param.name}"`);
        }
        typeWordOf(declaration.returns, `stored function "${name}", return type`);
    }
}

function typeWordOf(word: unknown, where: string): string {
    if (typeof word !== 'string' || !parseTypeWord(word)) {
        throw new HostDeclarationError(
            `${where}: "${String(word)}" is not a Minab type. Use one of TEXT, CITEXT, INTEGER, DECIMAL, BOOLEAN, DATE, TIME, DATETIME, UUID, JSON, with an optional ? or [].`
        );
    }
    return word;
}

/** The `fn` text of one declaration, and the line its source starts on (relative to this text). */
function fnText(declaration: StoredFunctionDeclaration): string {
    const params = declaration.params.map(p => `${p.name}: ${p.type}`).join(', ');
    return `fn ${declaration.name}(${params}): ${declaration.returns} {\n${declaration.source}\n}\n`;
}

interface BuildServices {
    services: MinabServices;
    shared: LangiumSharedServices;
}

let documentCounter = 0;

/** Parses and checks a text with the services, and removes the document again. */
async function check(set: BuildServices, text: string): Promise<{ model: Model; diagnostics: Diagnostic[]; syntax: boolean }> {
    const { shared } = set;
    const documents = shared.workspace.LangiumDocuments;
    const uri = URI.parse(`minab:///stored-functions/${documentCounter++}.minab`);
    let document: LangiumDocument<Model>;
    try {
        document = shared.workspace.LangiumDocumentFactory.fromString<Model>(text, uri);
        documents.addDocument(document);
        await shared.workspace.DocumentBuilder.build([document], { validation: { stopAfterLexingErrors: true, stopAfterParsingErrors: true } });
    } finally {
        if (documents.hasDocument(uri)) documents.deleteDocument(uri);
    }
    const { lexerErrors, parserErrors } = document.parseResult;
    return { model: document.parseResult.value, diagnostics: document.diagnostics ?? [], syntax: lexerErrors.length > 0 || parserErrors.length > 0 };
}

function fromDiagnostic(name: string, d: Diagnostic, bodyLine: number): StoredFunctionDiagnostic {
    const data = d.data as { params?: Record<string, string | number> } | undefined;
    return {
        function: name,
        severity: SEVERITIES[(d.severity ?? 1) as 1 | 2 | 3 | 4] ?? 'error',
        code: typeof d.code === 'string' ? d.code : 'unknown',
        message: typeof d.message === 'string' ? d.message : String(d.message),
        range: shift(d.range, bodyLine),
        params: data?.params ?? {}
    };
}

function made<C extends DiagnosticCode>(name: string, code: C, params: Record<string, string | number>, range = EMPTY): StoredFunctionDiagnostic {
    const message = (coded as (code: string, params: Record<string, string | number>) => { reason: string; params: Record<string, string | number> })(
        code,
        params
    );
    return { function: name, severity: 'error', code, message: message.reason, range, params: message.params };
}

/**
 * What a body reads that a stored function may not, with the node. A `.` inside a `[...]` filter
 * of the body is that filter's element, and a `^` inside two filters is the outer filter's element:
 * those are fine (the same rule as `minab-query-inlining.ts`).
 */
export function impureReads(decl: FunctionDecl, host: ResolvedHost, isStored: (name: string) => boolean): { what: ImpureRead; node: AstNode }[] {
    const found: { what: ImpureRead; node: AstNode }[] = [];
    const locals = new Set<string>(decl.params.map(p => p.name));
    for (const node of AstUtils.streamAllContents(decl)) {
        if (node.$type === 'VariableDecl') locals.add((node as AstNode & { name: string }).name);
    }
    for (const node of AstUtils.streamAllContents(decl)) {
        if (isQuery(node) || isSubquery(node) || isNamedScope(node) || isTableRef(node)) found.push({ what: 'table', node });
        else if (isCurrentRecord(node) && filtersAbove(node, decl) === 0) found.push({ what: 'record', node });
        else if (isParentRecord(node) && filtersAbove(node, decl) <= 1) found.push({ what: 'record', node });
        else if (isFieldValue(node) || isGroupKeyRef(node)) found.push({ what: 'record', node });
        else if (isSpecialUserRef(node) || isGroupRef(node)) found.push({ what: 'specialUser', node });
        else if (isInsertStatement(node) || isUpdateStatement(node) || isDeleteStatement(node)) found.push({ what: 'write', node });
        else if (isAssignmentStatement(node) && !assignsLocal(node.target, locals)) found.push({ what: 'write', node });
        else if (isCallExpression(node) && isNameRef(node.callee)) {
            const name = node.callee.name;
            if (CLOCK_BUILTINS.has(name)) found.push({ what: 'clock', node });
            else if (host.functions.has(name) && !isStored(name)) found.push({ what: 'hostFunction', node });
        } else if (isNameRef(node) && !(isCallExpression(node.$container) && node.$container.callee === node)) {
            if (host.inputs.has(node.name) && !locals.has(node.name)) found.push({ what: 'hostInput', node });
        }
    }
    return found;
}

function filtersAbove(node: AstNode, top: AstNode): number {
    let filters = 0;
    for (let child: AstNode = node; child !== top && child.$container; child = child.$container) {
        const parent = child.$container;
        if (isFilterAccess(parent) && parent.receiver !== child) filters++;
    }
    return filters;
}

function assignsLocal(target: AstNode, locals: ReadonlySet<string>): boolean {
    let root: AstNode = target;
    while (isMemberAccess(root) || isTupleAccess(root) || isFilterAccess(root)) root = root.receiver;
    return isNameRef(root) && locals.has(root.name);
}

/** The stored functions a body calls by name. */
function calls(decl: FunctionDecl, names: ReadonlySet<string>): string[] {
    const out = new Set<string>();
    for (const node of AstUtils.streamAllContents(decl)) {
        if (isCallExpression(node) && isNameRef(node.callee) && names.has(node.callee.name)) out.add(node.callee.name);
    }
    return [...out];
}

/** For each function on a cycle, the chain that starts and ends with it (`a → b → c → a`). */
function cycles(graph: ReadonlyMap<string, string[]>): Map<string, string[]> {
    const found = new Map<string, string[]>();
    for (const start of graph.keys()) {
        // Shortest path back to `start`, by breadth-first search.
        const previous = new Map<string, string>();
        const queue = [...(graph.get(start) ?? [])];
        for (const next of queue) if (!previous.has(next)) previous.set(next, start);
        let hit = queue.includes(start);
        for (let i = 0; i < queue.length && !hit; i++) {
            for (const next of graph.get(queue[i]) ?? []) {
                if (previous.has(next)) continue;
                previous.set(next, queue[i]);
                if (next === start) {
                    hit = true;
                    break;
                }
                queue.push(next);
            }
        }
        if (!hit) continue;
        const chain = [start];
        for (let at = previous.get(start)!; at !== start; at = previous.get(at)!) chain.unshift(at);
        found.set(start, [start, ...chain]);
    }
    return found;
}

/** Builds the library: checks every declaration and keeps the clean ones. */
export async function buildStoredLibrary(
    set: BuildServices,
    declarations: readonly StoredFunctionDeclaration[],
    host: ResolvedHost
): Promise<{ library: StoredLibrary; diagnostics: StoredFunctionDiagnostic[] }> {
    const diagnostics: StoredFunctionDiagnostic[] = [];
    if (declarations.length === 0) return { library: StoredLibrary.EMPTY, diagnostics };

    // Names: twice in the library, or the name of a host function or a host input.
    let candidates: StoredFunctionDeclaration[] = [];
    const seen = new Set<string>();
    for (const declaration of declarations) {
        const name = declaration.name;
        if (seen.has(name)) {
            diagnostics.push(made(name, 'function.nameTaken', { name, by: 'stored function' }));
            candidates = candidates.filter(c => c.name !== name);
            continue;
        }
        seen.add(name);
        if (host.functions.has(name)) diagnostics.push(made(name, 'function.nameTaken', { name, by: 'host function' }));
        else if (host.inputs.has(name)) diagnostics.push(made(name, 'function.nameTaken', { name, by: 'host input' }));
        else candidates.push(declaration);
    }

    // Each one alone: a syntax error, or a source that is not the body of one function.
    const parsed: StoredFunctionDeclaration[] = [];
    for (const declaration of candidates) {
        const alone = await check(set, fnText(declaration));
        const model = alone.model;
        const single =
            model.declarations.length === 1 && isFunctionDecl(model.declarations[0]) && model.declarations[0].name === declaration.name && !model.tail;
        if (alone.syntax) {
            for (const d of alone.diagnostics) diagnostics.push(fromDiagnostic(declaration.name, d, 1));
        } else if (!single) {
            diagnostics.push(made(declaration.name, 'syntax.parser', { message: 'the source must be the body of one function, between its { and }' }));
        } else {
            parsed.push(declaration);
        }
    }

    // All together, until every function left is clean.
    let remaining = parsed;
    const reported = new Set<string>(diagnostics.map(d => `${d.function}|${d.code}|${JSON.stringify(d.range)}`));
    const note = (d: StoredFunctionDiagnostic) => {
        const key = `${d.function}|${d.code}|${JSON.stringify(d.range)}`;
        if (reported.has(key)) return;
        reported.add(key);
        diagnostics.push(d);
    };
    for (;;) {
        if (remaining.length === 0) return { library: StoredLibrary.EMPTY, diagnostics };
        const lines: number[] = [];
        let text = '';
        let line = 0;
        for (const declaration of remaining) {
            const part = fnText(declaration);
            lines.push(line + 1);
            text += part;
            line += part.split('\n').length - 1;
        }
        const built = await check(set, text);
        const decls = built.model.declarations.filter(isFunctionDecl);
        const owner = (diagnosticLine: number): number => {
            let index = 0;
            for (let i = 0; i < lines.length; i++) if (lines[i] - 1 <= diagnosticLine) index = i;
            return index;
        };
        const broken = new Set<string>();
        for (const d of built.diagnostics) {
            const index = owner(d.range.start.line);
            const declaration = remaining[index];
            note(fromDiagnostic(declaration.name, d, lines[index]));
            if ((d.severity ?? 1) === 1) broken.add(declaration.name);
        }
        const names = new Set(remaining.map(d => d.name));
        const library = new StoredLibrary();
        decls.forEach((decl, i) => library.add(decl, remaining[i], lines[i]));
        decls.forEach((decl, i) => {
            for (const read of impureReads(decl, host, name => names.has(name))) {
                const range = read.node.$cstNode ? shift(read.node.$cstNode.range, lines[i]) : EMPTY;
                note(made(decl.name, 'function.notPure', { name: decl.name, what: read.what }, range));
                broken.add(decl.name);
            }
        });
        const graph = new Map(decls.map(decl => [decl.name, calls(decl, names)] as const));
        for (const [name, chain] of cycles(graph)) {
            note(made(name, 'function.recursive', { name, chain: chain.join(' → ') }));
            broken.add(name);
        }
        if (broken.size === 0) return { library, diagnostics };
        remaining = remaining.filter(d => !broken.has(d.name));
    }
}
