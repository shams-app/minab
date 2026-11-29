/**
 * Flows plan WFC.1 — stored functions in SQL: a call inside a query is copied into the statement, and
 * `compileRowSql` turns a condition on one row into one SQL boolean for a host's own `WHERE`. A differential test runs
 * the same conditions in the interpreter and in Postgres (PGlite, or `MINAB_TEST_DATABASE_URL`) and compares the rows.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { databaseScript } from '../src/host/ddl.js';
import type { Row } from '../src/language/minab-executor.js';
import { createMinab, type ClockPort, type StoredFunctionDeclaration } from '../src/runtime/index.js';
import { openTestDatabase, type TestDatabase } from './support/database.js';
import { invoiceSchema, vatOf } from './support/stored-functions.js';

const record = { isFieldRule: false, recordTable: 'Invoice' };

const grade: StoredFunctionDeclaration = {
    name: 'grade',
    params: [{ name: 'amount', type: 'DECIMAL' }],
    returns: 'TEXT',
    source: 'if amount >= 1000000 { "large" } else { switch amount { 0 => "none", _ => "small" } }',
    version: 'g1'
};
const withVat: StoredFunctionDeclaration = {
    name: 'withVat',
    params: [{ name: 'amount', type: 'DECIMAL' }],
    returns: 'DECIMAL',
    source: 'amount + vatOf(amount, 9)',
    version: 1
};
const letBody: StoredFunctionDeclaration = {
    name: 'halfOf',
    params: [{ name: 'amount', type: 'DECIMAL' }],
    returns: 'DECIMAL',
    source: 'let h: DECIMAL = amount / 2;\nh',
    version: 1
};

const storedFunctions = [vatOf, grade, withVat, letBody];
const minab = createMinab({ schema: invoiceSchema(), ruleContext: record, storedFunctions });

const tehran: ClockPort = { now: () => new Date('2026-11-28T09:30:00Z'), timeZone: 'Asia/Tehran' };

const ROWS: Row[] = [
    { id: 1, net: '1000000', total: '1090000', rate: 9, title: 'a', issuedOn: '2026-11-27', customer_id: null },
    { id: 2, net: '12000000', total: '13080000', rate: 9, title: 'b', issuedOn: '2026-11-28', customer_id: null },
    { id: 3, net: '0', total: '0', rate: 0, title: 'c', issuedOn: '2026-12-01', customer_id: null },
    { id: 4, net: '15000000.5', total: '1', rate: 20, title: 'd', issuedOn: '2027-01-01', customer_id: null },
    { id: 5, net: '999', total: '1088.91', rate: 9, title: 'e', issuedOn: '2025-01-01', customer_id: null }
];

let db: TestDatabase;

beforeAll(async () => {
    db = await openTestDatabase();
});

afterAll(async () => {
    await db?.close();
});

describe('a stored function inside a query', () => {
    test('#Invoice[vatOf(.net, 9) > 1000000] has the body inlined: one statement, the interpreter agrees (scenario 2)', async () => {
        const program = await minab.prepare('FROM Invoice WHERE vatOf(.net, 9) > 1000000 SELECT .id ORDERBY .id', { ruleContext: { isFieldRule: false } });
        expect(program.diagnostics).toEqual([]);
        const compiled = program.compile();
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;
        expect(compiled.sql.text).toMatch(/\bround\(/);
        expect(compiled.sql.text).not.toContain('vatOf');
        await db.isolated(databaseScript(invoiceSchema(), { Invoice: ROWS }), async () => {
            const result = await program.run({}, { data: { execute: q => db.query(q.text, q.params) } });
            expect(result).toMatchObject({ ok: true, stats: { statements: 1 } });
            const ids = ((result as { value: Row[] }).value ?? []).map(r => Number(r.id));
            // The interpreter on the same rows: one prepared rule, run on each row.
            const rule = await minab.prepare('vatOf(.net, 9) > 1000000');
            const expected: number[] = [];
            for (const row of ROWS) {
                const answer = await rule.run({ record: row });
                if (answer.ok && answer.value === true) expected.push(Number(row.id));
            }
            expect(ids).toEqual(expected);
            expect(ids).toEqual([2, 4]);
        });
    });

    test('if and switch become CASE, and a stored function that calls another is inlined too', async () => {
        const program = await minab.prepare('FROM Invoice WHERE grade(withVat(.net)) == "large" SELECT .id', { ruleContext: { isFieldRule: false } });
        expect(program.diagnostics).toEqual([]);
        const compiled = program.compile();
        expect(compiled.ok && compiled.sql.text).toContain('CASE');
    });

    test('a body with let lines cannot be copied into a query (the rule of a program fn)', async () => {
        const program = await minab.prepare('FROM Invoice WHERE halfOf(.net) > 1 SELECT .id', { ruleContext: { isFieldRule: false } });
        expect(program.diagnostics.map(d => d.code)).toEqual(['query.functionNotInlinable']);
        expect(program.diagnostics[0].params.name).toBe('halfOf');
        // Outside a query the interpreter runs it.
        expect(await (await minab.prepare('halfOf(.net) > 1')).run({ record: { net: 10 } })).toMatchObject({ ok: true, value: true });
    });
});

describe('compileRowSql', () => {
    test('scenario 6: vatOf(.net, 9) > 1000000 AND .issuedOn >= TODAY() is one SQL boolean with parameters', async () => {
        const program = await minab.prepare('vatOf(.net, 9) > 1000000 AND .issuedOn >= TODAY()');
        const sql = program.compileRowSql({ table: 'Invoice', alias: '_r0', clock: tehran });
        expect(sql.ok).toBe(true);
        if (!sql.ok) return;
        expect(sql.text).toContain('"_r0"."net"');
        expect(sql.text).toContain('"_r0"."issuedOn"');
        expect(sql.text).not.toContain('vatOf');
        expect(sql.params).toContain('Asia/Tehran');
        // Every parameter is used and none is missing (an argument used twice in the body uses its parameter twice).
        expect(new Set(sql.text.match(/\$\d+/g))).toEqual(new Set(sql.params.map((_, i) => `$${i + 1}`)));
    });

    test('paramOffset shifts every parameter, and leaves quoted names alone', async () => {
        const program = await minab.prepare('vatOf(.net, 9) > 1000000');
        const plain = program.compileRowSql({ table: 'Invoice', alias: 'r' });
        const shifted = program.compileRowSql({ table: 'Invoice', alias: 'x$1', paramOffset: 3 });
        expect(plain.ok && shifted.ok).toBe(true);
        if (!plain.ok || !shifted.ok) return;
        expect(shifted.params).toEqual(plain.params);
        const numbers = (text: string) => [...text.replace(/"(?:[^"]|"")*"/g, '').matchAll(/\$(\d+)/g)].map(m => Number(m[1]));
        expect(numbers(shifted.text)).toEqual(numbers(plain.text).map(n => n + 3));
        expect(shifted.text).toContain('"x$1"."net"');
    });

    const refusals: [string, string][] = [
        ['.customer.vip', 'it reads a link or a table'],
        ['COUNT(#Invoice) > 1', 'it reads a link or a table'],
        ['halfOf(.net) > 1', 'it has statements'],
        ['let x: INTEGER = 1;\n.rate > x', 'it has statements or declarations'],
        ['.net + 1', 'its answer is not BOOLEAN'],
        ['fxRate("EUR") > 1', 'it calls the host function "fxRate"'],
        ['url.x == url.y', 'it reads the host input "url"']
    ];
    test.each(refusals)('refuses %s', async (source, reason) => {
        const host = createMinab({
            schema: invoiceSchema(),
            ruleContext: record,
            storedFunctions,
            functions: [{ name: 'fxRate', params: [{ name: 'c', type: 'TEXT' }], returns: 'DECIMAL' }],
            inputs: { url: 'JSON' }
        });
        const program = await host.prepare(source);
        expect(program.ok).toBe(true);
        const sql = program.compileRowSql({ table: 'Invoice', alias: 'r' });
        expect(sql.ok).toBe(false);
        if (sql.ok) return;
        if (reason === 'it has statements') {
            // A body with let lines: refused by the compiler with the inlining rule's code.
            expect(sql.refused).toBe('query.functionNotInlinable');
            return;
        }
        expect(sql.refused).toBe('compile.notRowSql');
        expect(sql.error.message).toContain(reason);
    });

    test('another table, a program with errors, and a bad call', async () => {
        const program = await minab.prepare('.rate > 1');
        expect(program.compileRowSql({ table: 'Customer', alias: 'r' })).toMatchObject({ ok: false, refused: 'compile.notRowSql' });
        expect((await minab.prepare('.nope > 1')).compileRowSql({ table: 'Invoice', alias: 'r' })).toMatchObject({
            ok: false,
            refused: 'compile.programHasErrors'
        });
        expect(() => program.compileRowSql({ table: 'Invoice', alias: 'r', paramOffset: -1 })).toThrow(TypeError);
    });
});

describe('differential: the interpreter and the row SQL give the same rows', () => {
    const conditions = [
        'vatOf(.net, 9) > 1000000',
        'vatOf(.net, .rate) >= 90000 AND .rate > 0',
        '.total == .net + vatOf(.net, 9)',
        'grade(.net) == "large"',
        'grade(.net) == "none" OR grade(withVat(.net)) == "small"',
        'vatOf(.net, 9) > 1000000 AND .issuedOn >= TODAY()',
        'NOT (withVat(.net) > 1000 AND .title IN ["a", "e"])'
    ];
    test.each(conditions)('%s', async condition => {
        const program = await minab.prepare(condition, { expect: 'boolean' });
        expect(program.diagnostics).toEqual([]);
        const expected: number[] = [];
        for (const row of ROWS) {
            const result = await program.run({ record: row }, { clock: tehran });
            if (!result.ok) throw new Error(result.error.message);
            if (result.value === true) expected.push(Number(row.id));
        }
        const sql = program.compileRowSql({ table: 'Invoice', alias: '_r0', paramOffset: 1, clock: tehran });
        if (!sql.ok) throw new Error(sql.error.message);
        const rows = await db.isolated(databaseScript(invoiceSchema(), { Invoice: ROWS }), () =>
            db.query(`SELECT "_r0"."id" FROM "Invoice" AS "_r0" WHERE "_r0"."id" > $1 AND (${sql.text}) ORDER BY "_r0"."id"`, [0, ...sql.params])
        );
        expect(rows.map(r => Number(r.id))).toEqual(expected);
    });
});
