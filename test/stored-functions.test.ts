/**
 * Flows plan WFC.1 — stored functions: functions the host gives to `createMinab` as source text, called by name from
 * any program (`src/language/stored-functions.ts`). The SQL side is in `stored-functions-sql.test.ts`.
 */

import { EmptyFileSystem } from 'langium';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, test } from 'vitest';
import { createWorkerMinab } from '../src/browser/index.js';
import { serveMinab } from '../src/browser/worker.js';
import { parseDocument, quickFixes } from '../src/editor/index.js';
import { EMPTY_HOST } from '../src/language/host-declarations.js';
import { createMinabServices } from '../src/language/minab-module.js';
import { buildStoredLibrary } from '../src/language/stored-functions.js';
import { parseConfig } from '../src/host/config.js';
import { createMinab, HostDeclarationError, type StoredFunctionDeclaration } from '../src/runtime/index.js';
import { invoiceSchema, vatOf } from './support/stored-functions.js';

const record = { isFieldRule: false, recordTable: 'Invoice' };

function stored(name: string, source: string, params: { name: string; type: string }[] = [], returns = 'INTEGER'): StoredFunctionDeclaration {
    return { name, params, returns, source, version: 1 };
}

function runtime(storedFunctions: StoredFunctionDeclaration[], extra: Partial<Parameters<typeof createMinab>[0]> = {}) {
    return createMinab({ schema: invoiceSchema(), ruleContext: record, storedFunctions, ...extra });
}

describe('calling a stored function', () => {
    test('a form rule calls vatOf: BOOLEAN, tier local, and true for net 1,000,000 and total 1,090,000 (scenario 1)', async () => {
        const minab = runtime([vatOf]);
        const program = await minab.prepare('.total == .net + vatOf(.net, 9)', { expect: 'boolean' });
        expect(program.diagnostics).toEqual([]);
        expect(program.resultType).toBe('BOOLEAN');
        expect(program.analysis.tier).toBe('local');
        expect(program.analysis.storedFunctions).toEqual([{ name: 'vatOf', version: 3 }]);
        expect(program.analysis.userFunctions).toEqual([]);
        expect(program.analysis.hostFunctions).toEqual([]);
        const result = await program.run({ record: { net: '1000000', total: '1090000' } });
        expect(result).toMatchObject({ ok: true, value: true, stats: { statements: 0 } });
        expect(await minab.libraryDiagnostics()).toEqual([]);
    });

    test('the body may have let lines, if and switch, and call other stored functions', async () => {
        const minab = runtime([
            stored('double', 'x * 2', [{ name: 'x', type: 'INTEGER' }]),
            stored(
                'grade',
                'let d: INTEGER = double(x);\nif d > 10 { "high" } else { switch d { 0 => "none", _ => "low" } }',
                [{ name: 'x', type: 'INTEGER' }],
                'TEXT'
            ),
            stored('label', 'UPPER(grade(x))', [{ name: 'x', type: 'INTEGER' }], 'TEXT')
        ]);
        expect(await minab.libraryDiagnostics()).toEqual([]);
        const program = await minab.prepare('label(.rate)');
        expect(program.diagnostics).toEqual([]);
        expect(program.analysis.storedFunctions.map(f => f.name)).toEqual(['double', 'grade', 'label']);
        expect(program.analysis.tier).toBe('local');
        expect(await program.run({ record: { rate: 6 } })).toMatchObject({ ok: true, value: 'HIGH' });
        expect(await program.run({ record: { rate: 0 } })).toMatchObject({ ok: true, value: 'NONE' });
        expect(await program.run({ record: { rate: 2 } })).toMatchObject({ ok: true, value: 'LOW' });
    });

    test('calls are typed like host function calls: arity, argument types, no implicit conversion', async () => {
        const minab = runtime([vatOf]);
        expect((await minab.prepare('vatOf(.net)')).diagnostics.map(d => d.code)).toEqual(['call.userArity']);
        expect((await minab.prepare('vatOf(.title, 9)')).diagnostics.map(d => d.code)).toEqual(['call.argumentType']);
        // INTEGER and DECIMAL mix as everywhere.
        expect((await minab.prepare('vatOf(.rate, 9) > 1')).diagnostics).toEqual([]);
        expect((await minab.prepare('vatOf(.net, 9) == "x"')).ok).toBe(false);
    });

    test('a call whose argument reads a table is tier data, and dependsOn sees through the arguments', async () => {
        const minab = runtime([vatOf]);
        const local = await minab.prepare('vatOf(.net, .rate) > 0');
        expect(local.analysis.tier).toBe('local');
        expect(local.dependsOn('net')).toBe(true);
        expect(local.dependsOn('rate')).toBe(true);
        expect(local.dependsOn('total')).toBe(false);
        const data = await minab.prepare('vatOf(SUM(#Invoice.net), 9) > 0');
        expect(data.analysis.tier).toBe('data');
        expect(data.analysis.storedFunctions).toEqual([{ name: 'vatOf', version: 3 }]);
    });

    test('a nested call lists each stored function once, also when it is reached twice', async () => {
        const minab = runtime([stored('one', '1'), stored('two', 'one() + one()'), stored('three', 'two() + one()')]);
        const program = await minab.prepare('three() + two()');
        expect(program.analysis.storedFunctions).toEqual([
            { name: 'one', version: 1 },
            { name: 'three', version: 1 },
            { name: 'two', version: 1 }
        ]);
        expect(await program.run()).toMatchObject({ ok: true, value: 5 });
    });

    test('an unknown name suggests nothing new, but a stored name is known to the checker', async () => {
        const minab = runtime([vatOf]);
        expect((await minab.prepare('vatof(.net, 9) > 0')).diagnostics.map(d => d.code)).toEqual(['call.unknownFunction']);
        expect((await minab.prepare('vatOf(.net, 9) > 0')).ok).toBe(true);
    });
});

describe('the library check', () => {
    test('the result type must match returns (the existing rule)', async () => {
        const minab = runtime([stored('bad', '"text"')]);
        const diagnostics = await minab.libraryDiagnostics();
        expect(diagnostics.map(d => [d.function, d.code])).toEqual([['bad', 'type.functionReturnMismatch']]);
        // A function with an error is left out: a call to it is unknown.
        expect((await minab.prepare('bad()')).diagnostics.map(d => d.code)).toEqual(['call.unknownFunction']);
    });

    test('a range points inside the function source: line 3 of the body', async () => {
        const minab = runtime([stored('f', 'let a: INTEGER = 1;\nlet b: INTEGER = 2;\na + nope')]);
        const [diagnostic] = await minab.libraryDiagnostics();
        expect(diagnostic).toMatchObject({ function: 'f', code: 'scope.unknownName', range: { start: { line: 2, character: 4 } } });
    });

    test('a syntax error stays in its function; the others are kept', async () => {
        const minab = runtime([stored('broken', '1 +'), stored('good', '2')]);
        const diagnostics = await minab.libraryDiagnostics();
        expect(diagnostics.every(d => d.function === 'broken')).toBe(true);
        expect(diagnostics[0].code.startsWith('syntax.')).toBe(true);
        expect(await (await minab.prepare('good()')).run()).toMatchObject({ ok: true, value: 2 });
    });

    test('a source that closes its function and opens another is refused', async () => {
        const minab = runtime([stored('sneaky', '1 }\nfn other(): INTEGER { 2')]);
        expect((await minab.libraryDiagnostics()).map(d => [d.function, d.code])).toEqual([['sneaky', 'syntax.parser']]);
        expect((await minab.prepare('other()')).diagnostics.map(d => d.code)).toEqual(['call.unknownFunction']);
    });

    test('a function that calls a broken one is left out too', async () => {
        const minab = runtime([stored('bad', 'nope'), stored('user', 'bad() + 1')]);
        const codes = (await minab.libraryDiagnostics()).map(d => [d.function, d.code]);
        expect(codes).toContainEqual(['bad', 'scope.unknownName']);
        expect(codes).toContainEqual(['user', 'call.unknownFunction']);
    });

    test('a name needs a lowercase letter and may not be a table (the fn rules)', async () => {
        const minab = runtime([stored('TAX', '1'), stored('Invoice', '1')]);
        const codes = (await minab.libraryDiagnostics()).map(d => [d.function, d.code]);
        expect(codes).toContainEqual(['TAX', 'call.functionNameCase']);
        expect(codes).toContainEqual(['Invoice', 'scope.functionNameIsTable']);
    });

    test("a host developer's mistakes throw at createMinab", () => {
        expect(() => runtime([{ ...vatOf, name: 'not a name' }])).toThrow(HostDeclarationError);
        expect(() => runtime([{ ...vatOf, returns: 'MONEY' }])).toThrow(/not a Minab type/);
        expect(() =>
            runtime([
                {
                    ...vatOf,
                    params: [
                        { name: 'a', type: 'INTEGER' },
                        { name: 'a', type: 'INTEGER' }
                    ]
                }
            ])
        ).toThrow(/twice/);
        expect(() => runtime([{ ...vatOf, name: 'loop' }])).toThrow(/keyword/);
        expect(() => runtime([{ ...vatOf, source: 1 as unknown as string }])).toThrow(/source/);
    });
});

describe('function.nameTaken', () => {
    test('a name used twice in the library', async () => {
        const minab = runtime([stored('f', '1'), stored('f', '2')]);
        expect((await minab.libraryDiagnostics()).map(d => [d.function, d.code, d.params.by])).toEqual([['f', 'function.nameTaken', 'stored function']]);
        // Neither one is kept: the host must say which it means.
        expect((await minab.prepare('f()')).diagnostics.map(d => d.code)).toEqual(['call.unknownFunction']);
    });

    test('the name of a host function or a host input (scenario 5)', async () => {
        const minab = runtime([stored('findUser', '1'), stored('url', '1')], {
            functions: [{ name: 'findUser', params: [{ name: 'key', type: 'TEXT' }], returns: 'TEXT' }],
            inputs: { url: 'JSON' }
        });
        expect((await minab.libraryDiagnostics()).map(d => [d.function, d.code, d.params.by])).toEqual([
            ['findUser', 'function.nameTaken', 'host function'],
            ['url', 'function.nameTaken', 'host input']
        ]);
    });

    test("a program's fn with the name of a stored function (scenario 5)", async () => {
        const minab = runtime([vatOf]);
        const program = await minab.prepare('fn vatOf(a: DECIMAL, r: INTEGER): DECIMAL { a }\nvatOf(.net, 9) > 0');
        expect(program.diagnostics.map(d => d.code)).toEqual(['function.nameTaken']);
        expect(program.diagnostics[0].params).toEqual({ name: 'vatOf', by: 'stored function' });
    });

    test('a let or a parameter may not reuse a stored name (the existing rule)', async () => {
        const minab = runtime([vatOf]);
        expect((await minab.prepare('let vatOf: INTEGER = 1;\nvatOf == 1')).diagnostics.map(d => d.code)).toContain('scope.nameIsFunction');
    });
});

describe('function.notPure', () => {
    const cases: [string, string, string][] = [
        ['table', 'COUNT(#Invoice)', 'INTEGER'],
        ['table', '(FROM Invoice SELECT COUNT(.id))', 'INTEGER'],
        ['record', '.rate', 'INTEGER'],
        ['record', 'COUNT(^)', 'INTEGER'],
        ['hostInput', 'url.x', 'JSON'],
        ['specialUser', '@currentUser == @currentUser', 'BOOLEAN'],
        ['clock', 'TODAY()', 'DATE'],
        ['clock', 'NOW()', 'DATETIME'],
        ['hostFunction', 'fxRate("EUR")', 'DECIMAL']
    ];
    test.each(cases)('a body that reads %s: %s', async (what, source, returns) => {
        const minab = runtime([stored('f', source, [], returns)], {
            functions: [{ name: 'fxRate', params: [{ name: 'c', type: 'TEXT' }], returns: 'DECIMAL' }],
            inputs: { url: 'JSON' }
        });
        const pure = (await minab.libraryDiagnostics()).filter(d => d.code === 'function.notPure');
        expect(pure.map(d => d.params.what)).toContain(what);
        expect((await minab.prepare('f()')).diagnostics.map(d => d.code)).toEqual(['call.unknownFunction']);
    });

    test('a body that writes', async () => {
        const minab = runtime([stored('f', 'DELETE #Invoice;\n1')]);
        expect((await minab.libraryDiagnostics()).filter(d => d.code === 'function.notPure').map(d => d.params.what)).toContain('write');
    });

    test('scenario 3: COUNT(#Order) is table, TODAY() is clock', async () => {
        const minab = createMinab({
            schema: parseConfig({ schema: { tables: [{ name: 'Order', primaryKey: 'id', columns: { id: 'INTEGER' } }] } }).schema,
            storedFunctions: [stored('orders', 'COUNT(#Order)'), stored('today', 'TODAY()', [], 'DATE')]
        });
        const pure = (await minab.libraryDiagnostics()).filter(d => d.code === 'function.notPure');
        expect(pure.map(d => [d.function, d.params.what])).toEqual([
            ['orders', 'table'],
            ['today', 'clock']
        ]);
        expect(pure[1].range).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: 7 } });
    });

    test('assigning a local is fine', async () => {
        const minab = runtime([stored('f', 'let a: INTEGER = x;\na += 1;\na', [{ name: 'x', type: 'INTEGER' }])]);
        expect(await minab.libraryDiagnostics()).toEqual([]);
        expect(await (await minab.prepare('f(1) == 2')).run()).toMatchObject({ ok: true, value: true });
    });
});

describe('function.recursive', () => {
    test('a → b → c → a names the chain (scenario 4)', async () => {
        const minab = runtime([stored('a', 'b() + 1'), stored('b', 'c() + 1'), stored('c', 'a() + 1')]);
        const recursive = (await minab.libraryDiagnostics()).filter(d => d.code === 'function.recursive');
        expect(recursive.map(d => [d.function, d.params.chain])).toEqual([
            ['a', 'a → b → c → a'],
            ['b', 'b → c → a → b'],
            ['c', 'c → a → b → c']
        ]);
    });

    test('a function that calls itself', async () => {
        const minab = runtime([stored('loop1', 'loop1() + 1')]);
        expect((await minab.libraryDiagnostics()).map(d => [d.code, d.params.chain])).toEqual([['function.recursive', 'loop1 → loop1']]);
    });

    test('a function that calls into a cycle, but is not on it, is left out once the cycle is', async () => {
        const minab = runtime([stored('a', 'b()'), stored('b', 'a()'), stored('caller', 'a()')]);
        const codes = (await minab.libraryDiagnostics()).map(d => [d.function, d.code]);
        expect(codes).toEqual([
            ['a', 'function.recursive'],
            ['b', 'function.recursive'],
            ['caller', 'call.unknownFunction']
        ]);
    });
});

describe('errors inside a stored function', () => {
    test('a run error names the function and points inside its source', async () => {
        const minab = runtime([
            stored(
                'ratio',
                'let x: DECIMAL = a;\nx / b',
                [
                    { name: 'a', type: 'DECIMAL' },
                    { name: 'b', type: 'DECIMAL' }
                ],
                'DECIMAL'
            ),
            stored('outer', 'ratio(a, 0) + 1', [{ name: 'a', type: 'DECIMAL' }], 'DECIMAL')
        ]);
        const result = await (await minab.prepare('outer(.net) > 0')).run({ record: { net: 5 } });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.code).toBe('eval.divisionByZero');
        expect(result.error.params.function).toBe('ratio');
        expect(result.error.range).toEqual({ start: { line: 1, character: 0 }, end: { line: 1, character: 5 } });
    });

    test('a call through stored functions counts toward the call depth limit', async () => {
        const minab = runtime([stored('one', '1'), stored('two', 'one()'), stored('three', 'two()')], { limits: { callDepth: 2 } });
        const result = await (await minab.prepare('three() == 1')).run();
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('limit.callDepth');
    });
});

describe('the runtime option', () => {
    test('no stored functions: libraryDiagnostics is empty and nothing changes', async () => {
        const minab = createMinab({ schema: invoiceSchema(), ruleContext: record });
        expect(await minab.libraryDiagnostics()).toEqual([]);
        const program = await minab.prepare('.net > 1');
        expect(program.analysis.storedFunctions).toEqual([]);
    });

    test('the library is checked once, and every rule context sees it', async () => {
        const minab = runtime([vatOf]);
        const a = await minab.prepare('vatOf(.net, 9) > 0');
        const b = await minab.prepare('vatOf(2.5, 9)', { ruleContext: { isFieldRule: false } });
        expect(a.ok && b.ok).toBe(true);
        expect(await b.run()).toMatchObject({ ok: true, value: '0' });
        expect(minab.cacheStats().openDocuments).toBe(0);
    });

    test('a disposed runtime refuses libraryDiagnostics', async () => {
        const minab = runtime([vatOf]);
        minab.dispose();
        await expect(minab.libraryDiagnostics()).rejects.toThrow(/disposed/);
    });
});

describe('the browser worker', () => {
    test('a worker runtime made with the same library gives scenario 1 the same answer (scenario 7)', async () => {
        const { port1, port2 } = new MessageChannel();
        const server = serveMinab(port2 as never);
        const minab = createWorkerMinab({ worker: () => port1 as never, schema: invoiceSchema(), ruleContext: record, storedFunctions: [vatOf] });
        try {
            const program = await minab.prepare('.total == .net + vatOf(.net, 9)', { expect: 'boolean' });
            expect(program.diagnostics).toEqual([]);
            expect(program.analysis.tier).toBe('local');
            expect(program.analysis.storedFunctions).toEqual([{ name: 'vatOf', version: 3 }]);
            expect(await program.run({ record: { net: '1000000', total: '1090000' } })).toMatchObject({ ok: true, value: true });
        } finally {
            minab.dispose();
            server.close();
            port1.close();
            port2.close();
        }
    });
});

describe('Turkish letter case (Ask first 2)', () => {
    test('a language that is not "tr" is a run error; a language from an expression runs in the interpreter', async () => {
        const minab = runtime([]);
        const bad = await (await minab.prepare('UPPER(.title, "xx")')).run({ record: { title: 'i' } });
        expect(bad.ok).toBe(false);
        if (!bad.ok) expect(bad.error.message).toContain("the only language is 'tr'");
        const fromColumn = await (await minab.prepare('UPPER(.title, LOWER("TR"))')).run({ record: { title: 'iı' } });
        expect(fromColumn).toMatchObject({ ok: true, value: 'İI' });
    });

    test('in SQL the language must be the literal "tr"', async () => {
        const minab = runtime([]);
        const literal = (await minab.prepare('FROM Invoice WHERE UPPER(.title, "tr") == "İ" SELECT .id', { ruleContext: { isFieldRule: false } })).compile();
        expect(literal.ok && literal.sql.text).toContain('translate(');
        const computed = (await minab.prepare('FROM Invoice WHERE UPPER(.title, .title) == "İ" SELECT .id', { ruleContext: { isFieldRule: false } })).compile();
        expect(computed).toMatchObject({ ok: false, error: { code: 'compile.notSql' } });
    });

    test('a stored function may use it', async () => {
        const minab = runtime([stored('city', 'UPPER(name, "tr")', [{ name: 'name', type: 'TEXT' }], 'TEXT')]);
        expect(await (await minab.prepare('city("istanbul") == "İSTANBUL"')).run()).toMatchObject({ ok: true, value: true });
    });
});

describe('suggestions', () => {
    test('an unknown name suggests a stored function ("Did you mean vatOf?")', async () => {
        const { shared, Minab } = createMinabServices(EmptyFileSystem, invoiceSchema(), record);
        const { library } = await buildStoredLibrary({ services: Minab, shared }, [vatOf], EMPTY_HOST);
        Minab.schema.attachStoredLibrary(library);
        const source = 'vatof(.net, 9) > 0';
        const doc = parseDocument(Minab, source);
        await shared.workspace.DocumentBuilder.build([doc.document], { validation: true });
        const found = (doc.document.diagnostics ?? []).find(d => d.code === 'call.unknownFunction');
        expect(found).toBeDefined();
        const fixes = quickFixes(doc, {
            code: 'call.unknownFunction',
            range: found!.range,
            params: (found!.data as { params: Record<string, string> }).params
        });
        expect(fixes.map(f => f.title)).toEqual(['Did you mean vatOf?']);
    });
});
