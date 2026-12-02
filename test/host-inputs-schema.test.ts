/**
 * Flows WFC.4 — host inputs that follow the schema: a record of a table (`#Order`), a list of records (`#Order[]`),
 * objects inside objects and users as fields of an object.
 */

import { readFileSync } from 'node:fs';
import { EmptyFileSystem } from 'langium';
import { describe, expect, test } from 'vitest';
import { complete, hover, parseDocument } from '../src/editor/index.js';
import { createMinabServices } from '../src/language/minab-module.js';
import { parseConfig } from '../src/host/config.js';
import { resolveHostDeclarations } from '../src/language/host-declarations.js';
import type { MinabSchema } from '../src/language/schema.js';
import { FixtureDirectory } from '../src/host/fixture-executor.js';
import { createMinab, HostDeclarationError, type DataPort, type HostInputType, type StoredFunctionDeclaration } from '../src/runtime/index.js';

/** `Order` has a link `customer` (with the key twin `customerKey`, as Shamsine gives it) and `Customer` has a name. */
function shopSchema(version = 'shop-1'): MinabSchema {
    const { schema } = parseConfig({
        schema: {
            tables: [
                { name: 'Customer', primaryKey: 'id', columns: { id: 'UUID', name: 'TEXT', vip: 'BOOLEAN' } },
                {
                    name: 'Order',
                    primaryKey: 'id',
                    columns: {
                        id: 'UUID',
                        amount: 'DECIMAL',
                        status: 'TEXT?',
                        customer: { ref: 'Customer', nullable: true, foreignKey: 'customer' },
                        customerKey: { type: 'UUID?', sqlName: 'customer' },
                        owner: { ref: '@USER', nullable: true }
                    }
                }
            ]
        }
    });
    return { ...schema, version };
}

const inputs = {
    request: '#Order',
    items: '#Order[]',
    steps: { managerApproval: { approver: 'USER', comment: 'TEXT?' } },
    vars: { total: 'DECIMAL' }
};

const shop = () => createMinab({ schema: shopSchema(), inputs });

describe('declaring the new kinds (Ask first 1)', () => {
    test('a record, a list of records and objects inside objects are accepted', () => {
        const host = resolveHostDeclarations({ inputs }, shopSchema());
        expect(host.inputs.get('request')).toEqual({ kind: 'record', table: 'Order', nullable: false });
        expect(host.inputs.get('items')).toEqual({ kind: 'collection', table: 'Order' });
        expect(host.inputs.get('steps')).toEqual({ kind: 'record', table: '@steps' });
        expect([...host.inputTables.keys()].sort()).toEqual(['@steps', '@steps.managerApproval', '@vars']);
        expect(resolveHostDeclarations({ inputs: { request: '#Order?' } }, shopSchema()).inputs.get('request')).toEqual({
            kind: 'record',
            table: 'Order',
            nullable: true
        });
    });

    test('a table that is not in the schema is a declaration error that names it', () => {
        for (const declaration of [{ request: '#Missing' }, { a: { b: '#Missing[]' } }] as Array<Record<string, HostInputType>>) {
            expect(() => createMinab({ schema: shopSchema(), inputs: declaration })).toThrow(HostDeclarationError);
            expect(() => createMinab({ schema: shopSchema(), inputs: declaration })).toThrow(/"#Missing" is not a table of the schema/);
        }
    });

    test('4 levels of objects are fine, 5 are a declaration error', () => {
        // The input object is level 1: `a` has `b` (level 2), `c` (3) and `d` (4).
        const four = { a: { b: { c: { d: { e: 'TEXT' } } } } };
        expect(() => createMinab({ schema: shopSchema(), inputs: four })).not.toThrow();
        const five = { a: { b: { c: { d: { e: { f: 'TEXT' } } } } } };
        expect(() => createMinab({ schema: shopSchema(), inputs: five })).toThrow(HostDeclarationError);
        expect(() => createMinab({ schema: shopSchema(), inputs: five })).toThrow(/up to 4 levels/);
    });

    test('a user is a field of an object, never a top-level input', () => {
        for (const word of ['USER', 'USER?', 'USER[]']) {
            expect(() => createMinab({ schema: shopSchema(), inputs: { who: word } })).toThrow(/cannot be a host input by itself/);
            expect(() => createMinab({ schema: shopSchema(), inputs: { receipt: { who: word } } })).not.toThrow();
        }
    });

    test('a bad word or an empty object inside an object names the path', () => {
        expect(() => createMinab({ schema: shopSchema(), inputs: { a: { b: { c: 'NUMBER' } } } })).toThrow('host input "a", field "b.c"');
        expect(() => createMinab({ schema: shopSchema(), inputs: { a: { b: {} } } })).toThrow('a record needs at least one field');
    });

    test('a flat object of scalar words declares exactly as before: same types, same key', () => {
        const host = resolveHostDeclarations({ inputs: { currentUser: { id: 'TEXT', roles: 'TEXT[]' } } }, shopSchema());
        expect(host.inputs.get('currentUser')).toEqual({ kind: 'record', table: '@currentUser' });
        expect(host.inputTables.get('@currentUser')?.columns).toEqual([
            { name: 'id', type: { kind: 'scalar', type: { kind: 'scalar', base: 'TEXT', nullable: false, array: false, arrayNullable: false } } },
            { name: 'roles', type: { kind: 'scalar', type: { kind: 'scalar', base: 'TEXT', nullable: false, array: true, arrayNullable: false } } }
        ]);
        // The key of the old shape, written down: a change of it would drop every cached service set of a host.
        expect(host.key).toBe(
            '[[],[["currentUser",{"kind":"record","table":"@currentUser"},[{"name":"id","type":{"kind":"scalar","type":{"kind":"scalar","base":"TEXT","nullable":false,"array":false,"arrayNullable":false}}},{"name":"roles","type":{"kind":"scalar","type":{"kind":"scalar","base":"TEXT","nullable":false,"array":true,"arrayNullable":false}}}]]]]'
        );
    });

    test('every new shape is part of the service cache key', () => {
        const keyOf = (declared: Record<string, unknown>) => resolveHostDeclarations({ inputs: declared as never }, shopSchema()).key;
        const keys = [
            keyOf({ a: '#Order' }),
            keyOf({ a: '#Order?' }),
            keyOf({ a: '#Order[]' }),
            keyOf({ a: { b: { c: 'TEXT' } } }),
            keyOf({ a: { b: { c: 'TEXT?' } } }),
            keyOf({ a: { b: 'USER' } }),
            keyOf({ a: { b: 'USER?' } }),
            keyOf({ a: { b: '#Order' } })
        ];
        expect(new Set(keys).size).toBe(keys.length);
    });
});

describe('typing (Ask first 1, the example)', () => {
    test('the columns of the table, with the types of the schema', async () => {
        const amount = await shop().prepare('request.amount > 1000000');
        expect(amount.diagnostics).toEqual([]);
        expect(amount.resultType).toBe('BOOLEAN');
        expect((await shop().prepare('request.customer.name')).resultType).toBe('TEXT');
        expect((await shop().prepare('request.status')).resultType).toBe('TEXT?');
        expect((await shop().prepare('request.owner.email')).resultType).toBe('CITEXT?');
    });

    test('a misspelt column is the same error as for `.` in a rule on the table', async () => {
        const program = await shop().prepare('request.ammount > 1');
        expect(program.ok).toBe(false);
        expect(program.diagnostics).toMatchObject([
            { code: 'scope.unknownColumn', params: { column: 'ammount', table: 'Order' }, range: { start: { character: 0 }, end: { character: 15 } } }
        ]);
        const rule = createMinab({ schema: shopSchema(), ruleContext: { recordTable: 'Order', isFieldRule: false } });
        expect((await rule.prepare('.ammount > 1')).diagnostics).toMatchObject([
            { code: 'scope.unknownColumn', params: { column: 'ammount', table: 'Order' } }
        ]);
        const link = await shop().prepare('request.customer.nme');
        expect(link.diagnostics.map(d => d.code)).toContain('scope.unknownColumn');
    });

    test('a list of records works with the aggregates, a filter, IN and a broadcast column', async () => {
        for (const [text, type] of [
            ['COUNT(items[.amount > 100])', 'INTEGER'],
            ['SUM(items.amount)', 'DECIMAL'],
            ['COUNT(items)', 'INTEGER'],
            ['"open" IN items.status', 'BOOLEAN'],
            ['items[.amount > 100].id', 'UUID[]']
        ]) {
            const program = await shop().prepare(text);
            expect({ text, diagnostics: program.diagnostics }).toEqual({ text, diagnostics: [] });
            expect(program.resultType).toBe(type);
        }
        expect((await shop().prepare('items[.ammount > 100]')).diagnostics.map(d => d.code)).toContain('scope.unknownColumn');
    });

    test('an object inside an object, and the USER field of it', async () => {
        const comment = await shop().prepare('steps.managerApproval.comment');
        expect(comment.diagnostics).toEqual([]);
        expect(comment.resultType).toBe('TEXT?');
        expect((await shop().prepare('steps.managerApproval.approver.email')).resultType).toBe('CITEXT?');
        expect((await shop().prepare('steps.managerApproval.approver.role == "manager"')).resultType).toBe('BOOLEAN');
        expect((await shop().prepare('steps.financeApproval.comment')).diagnostics.map(d => d.code)).toContain('scope.unknownColumn');
        expect((await shop().prepare('steps.managerApproval.note')).diagnostics.map(d => d.code)).toContain('scope.unknownColumn');
        expect((await shop().prepare('vars.total + 1')).resultType).toBe('DECIMAL');
    });

    test('the example of the card types as one BOOLEAN', async () => {
        const program = await shop().prepare('request.amount > 1000000 AND steps.managerApproval.approver.role == "manager"');
        expect(program.diagnostics).toEqual([]);
        expect(program.resultType).toBe('BOOLEAN');
    });

    test('a record that may be null follows the null rules of ?', async () => {
        const minab = createMinab({ schema: shopSchema(), inputs: { request: '#Order?' } });
        expect((await minab.prepare('request.amount')).resultType).toBe('DECIMAL');
        expect((await minab.prepare('request == null')).diagnostics).toEqual([]);
    });
});

/** A data port that records every call and answers with `rows`. */
function fakeData(rows: Record<string, unknown>[] = [{ value: true }]) {
    const calls: { text: string; params: unknown[] }[] = [];
    const port: DataPort = {
        execute: query => {
            calls.push({ text: query.text, params: query.params });
            return Promise.resolve(rows);
        }
    };
    return { port, calls };
}

const orders = [
    { id: 'o-1', amount: 50, status: 'open', customerKey: null },
    { id: 'o-2', amount: 150, status: 'open', customerKey: 'c-1' },
    { id: 'o-3', amount: 400, status: 'paid', customerKey: 'c-2' }
];

/** The run value as text, so a `DECIMAL` (an exact value) compares by what it shows. */
async function valueOf(
    text: string,
    hostInputs: Record<string, unknown>,
    ports: Parameters<ReturnType<typeof shop>['prepare']> extends never ? never : object = {}
) {
    const program = await shop().prepare(text);
    expect(program.diagnostics).toEqual([]);
    const result = await program.run({ hostInputs }, ports);
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.value;
}

describe('evaluation (Ask first 1, Must 3)', () => {
    test('a record input reads its scalar columns, as `.` does in a rule on the table', async () => {
        const request = { id: 'o-2', amount: 1500, status: 'open', customerKey: 'c-1' };
        expect(await valueOf('request.amount > 1000', { request })).toBe(true);
        expect(await valueOf('request.status == "open"', { request })).toBe(true);
        // A DECIMAL given as text is read as an exact number.
        expect(String(await valueOf('request.amount + 0.5', { request: { ...request, amount: '1500.25' } }))).toBe('1500.75');
    });

    test('a link read is a keyed lookup through the data port', async () => {
        const { port, calls } = fakeData([{ value: 'Ada' }]);
        const request = { id: 'o-2', amount: 150, status: 'open', customerKey: 'c-1' };
        expect(await valueOf('request.customer.name', { request }, { data: port })).toBe('Ada');
        expect(calls).toHaveLength(1);
        expect(calls[0].text).toContain('"Customer"');
        expect(calls[0].params).toContain('c-1');
    });

    test('a link read with no data port fails as it does for `.` in a rule', async () => {
        const request = { id: 'o-2', amount: 150, status: 'open', customerKey: 'c-1' };
        const program = await shop().prepare('request.customer.name');
        const host = await program.run({ hostInputs: { request } });
        const rule = createMinab({ schema: shopSchema(), ruleContext: { recordTable: 'Order', isFieldRule: false } });
        const same = await (await rule.prepare('.customer.name')).run({ record: request });
        expect(host.ok).toBe(false);
        expect(same.ok).toBe(false);
        expect(host.ok === false && same.ok === false && host.error.code).toBe(same.ok === false && same.error.code);
    });

    test('a link that holds nothing reads null, with no query', async () => {
        // The lookup runs with the key the record holds (none), so it finds no row.
        const { port, calls } = fakeData([{ value: null }]);
        const request = { id: 'o-1', amount: 50, status: 'open', customerKey: null };
        expect(await valueOf('request.customer.name', { request }, { data: port })).toBeNull();
        expect(calls).toHaveLength(1);
        expect(calls[0].params).toContain(null);
    });

    test('a list of records: COUNT with a filter, SUM, IN, a broadcast column, and a loop', async () => {
        expect(await valueOf('COUNT(items[.amount > 100])', { items: orders })).toBe(2);
        expect(String(await valueOf('SUM(items.amount)', { items: orders }))).toBe('600');
        expect(await valueOf('COUNT(items)', { items: orders })).toBe(3);
        expect(await valueOf('"paid" IN items.status', { items: orders })).toBe(true);
        expect(await valueOf('"void" IN items.status', { items: orders })).toBe(false);
        expect(await valueOf('items[.amount > 100].id', { items: orders })).toEqual(['o-2', 'o-3']);
        expect(await valueOf('COUNT(items[.status == "open"])', { items: [] })).toBe(0);
        const loop = 'let total: DECIMAL = 0; loop o in items { total += o.amount; } total';
        expect(String(await valueOf(loop, { items: orders }))).toBe('600');
    });

    test('a list of records never reads the table and never reaches the data port', async () => {
        const { port, calls } = fakeData();
        expect(await valueOf('COUNT(items[.amount > 100])', { items: orders }, { data: port })).toBe(2);
        expect(calls).toHaveLength(0);
    });

    test('a link read inside a filter over a list is a keyed lookup too', async () => {
        const { port, calls } = fakeData([{ value: 'Ada' }]);
        expect(await valueOf('COUNT(items[.customer.name == "Ada"])', { items: orders.slice(1, 2) }, { data: port })).toBe(1);
        expect(calls[0].params).toContain('c-1');
    });

    test('a nested value is read by its path', async () => {
        const steps = { managerApproval: { approver: 'usr_1', comment: 'looks fine' } };
        expect(await valueOf('steps.managerApproval.comment', { steps })).toBe('looks fine');
        expect(await valueOf('steps.managerApproval.comment', { steps: { managerApproval: { approver: 'usr_1' } } })).toBeNull();
        expect(await valueOf('vars.total + 1', { vars: { total: 4 } })).toBeDefined();
    });

    test('a missing object of the value is eval.missingInput with the path, not a crash', async () => {
        const program = await shop().prepare('steps.managerApproval.comment');
        for (const [hostInputs, path] of [
            [{ steps: {} }, 'steps.managerApproval'],
            [{ steps: { managerApproval: null } }, 'steps.managerApproval'],
            [{ steps: { managerApproval: undefined } }, 'steps.managerApproval']
        ] as const) {
            const result = await program.run({ hostInputs });
            expect(result).toMatchObject({ ok: false, error: { code: 'eval.missingInput', params: { name: 'steps', path } } });
        }
        // The whole input is missing: the name alone, as before.
        const whole = await program.run({ hostInputs: {} });
        expect(whole).toMatchObject({ ok: false, error: { code: 'eval.missingInput', params: { name: 'steps' } } });
        expect(whole.ok === false && whole.error.params).toEqual({ name: 'steps' });
        const list = await (await shop().prepare('COUNT(items)')).run({ hostInputs: { items: null } });
        expect(list).toMatchObject({ ok: false, error: { code: 'eval.missingInput', params: { name: 'items' } } });
        const record = await (await shop().prepare('request.amount')).run({ hostInputs: { request: null } });
        expect(record).toMatchObject({ ok: false, error: { code: 'eval.missingInput', params: { name: 'request' } } });
    });

    test('a record that may be null reads as null', async () => {
        const minab = createMinab({ schema: shopSchema(), inputs: { request: '#Order?' } });
        const program = await minab.prepare('request.amount');
        expect(await program.run({ hostInputs: { request: null } })).toMatchObject({ ok: true, value: null });
    });
});

describe('users, records in objects, and what is refused', () => {
    const directory = () =>
        new FixtureDirectory({
            users: [{ id: 'usr_1', name: 'Sara', email: 'sara@example.com', role: 'manager' }],
            groups: [],
            routes: [],
            specialUsers: {}
        });

    test('the USER field of an object is a directory user', async () => {
        const fixture = directory();
        try {
            const steps = { managerApproval: { approver: 'usr_1', comment: null } };
            const ports = { directory: fixture };
            expect(await valueOf('steps.managerApproval.approver.role == "manager"', { steps }, ports)).toBe(true);
            expect(await valueOf('steps.managerApproval.approver.name', { steps }, ports)).toBe('Sara');
            expect(await valueOf('steps.managerApproval.approver.id', { steps }, ports)).toBe('usr_1');
        } finally {
            fixture.close();
        }
    });

    test('USER? may be empty, USER may not, USER[] is a set of users', async () => {
        const minab = createMinab({ schema: shopSchema(), inputs: { receipt: { by: 'USER?', next: 'USER', all: 'USER[]' } } });
        const fixture = directory();
        try {
            const alone = await (
                await minab.prepare('receipt.`by` == null')
            ).run({ hostInputs: { receipt: { by: null, next: 'usr_1', all: [] } } }, { directory: fixture });
            expect(alone).toMatchObject({ ok: true, value: true });
            const nobody = await (
                await minab.prepare('receipt.next.id')
            ).run({ hostInputs: { receipt: { by: null, next: null, all: [] } } }, { directory: fixture });
            expect(nobody).toMatchObject({ ok: false, error: { code: 'eval.missingInput', params: { name: 'receipt', path: 'receipt.next' } } });
            const many = await (
                await minab.prepare('COUNT(receipt.all)')
            ).run({ hostInputs: { receipt: { by: null, next: 'usr_1', all: ['usr_1'] } } }, { directory: fixture });
            expect(many).toMatchObject({ ok: true, value: 1 });
        } finally {
            fixture.close();
        }
    });

    test('a record inside an object keeps its links: a keyed lookup through the data port', async () => {
        const minab = createMinab({ schema: shopSchema(), inputs: { flow: { order: '#Order', lines: '#Order[]' } } });
        const { port, calls } = fakeData([{ value: 'Ada' }]);
        const flow = { order: orders[1], lines: orders };
        const name = await (await minab.prepare('flow.order.customer.name')).run({ hostInputs: { flow } }, { data: port });
        expect(name).toMatchObject({ ok: true, value: 'Ada' });
        expect(calls[0].params).toContain('c-1');
        const count = await (await minab.prepare('COUNT(flow.lines[.amount > 100])')).run({ hostInputs: { flow } });
        expect(count).toMatchObject({ ok: true, value: 2 });
        const missing = await (await minab.prepare('flow.order.amount')).run({ hostInputs: { flow: { lines: [] } } });
        expect(missing).toMatchObject({ ok: false, error: { code: 'eval.missingInput', params: { name: 'flow', path: 'flow.order' } } });
    });

    test('a link of the records of a list is not followed in memory: a clear run error, never a quiet null', async () => {
        const program = await shop().prepare('items.customer.name');
        expect(program.diagnostics).toEqual([]);
        const { port, calls } = fakeData([{ value: 'Ada' }]);
        const result = await program.run({ hostInputs: { items: orders } }, { data: port });
        expect(result).toMatchObject({ ok: false, error: { code: 'eval.failed' } });
        expect(result.ok === false && result.error.message).toContain('is a link of a record in a list');
        expect(calls).toHaveLength(0);
    });

    test('a plain value in a field that is not an object is a run error that names the input', async () => {
        const result = await (await shop().prepare('steps.managerApproval.comment')).run({ hostInputs: { steps: { managerApproval: 'x' } } });
        expect(result).toMatchObject({ ok: false, error: { code: 'eval.failed' } });
        expect(result.ok === false && result.error.message).toContain('steps.managerApproval');
    });
});

describe('tier and SQL (Must 4)', () => {
    test('the SQL compiler refuses a program over a list of records, a record or an object', async () => {
        for (const text of ['COUNT(items[.amount > 100])', 'request.amount > 1', 'request.customer.name', 'steps.managerApproval.comment']) {
            const compiled = (await shop().prepare(text)).compile();
            expect({ text, ok: compiled.ok }).toEqual({ text, ok: false });
        }
    });

    test('a host input becomes only a bound value in a query, never a table', async () => {
        const { port, calls } = fakeData([{ id: 'o-9' }]);
        const program = await shop().prepare('FROM Order WHERE .amount > request.amount SELECT .id');
        expect(program.diagnostics).toEqual([]);
        const result = await program.run({ hostInputs: { request: orders[1] } }, { data: port });
        expect(result).toMatchObject({ ok: true, value: [{ id: 'o-9' }] });
        expect(calls).toHaveLength(1);
        expect(calls[0].params).toContain('150');
    });
});

describe('analysis: the tier and the parts of an input a program reads (Ask first 2, Must 4 and 5)', () => {
    const analysis = async (text: string, minab = shop()) => {
        const program = await minab.prepare(text);
        expect({ text, diagnostics: program.diagnostics }).toEqual({ text, diagnostics: [] });
        return program.analysis;
    };

    test('a scalar read is local, a link read is data', async () => {
        for (const text of [
            'request.amount > 1000000',
            'steps.managerApproval.comment',
            'COUNT(items[.amount > 100])',
            'SUM(items.amount)',
            'vars.total + 1'
        ]) {
            expect({ text, tier: (await analysis(text)).tier }).toEqual({ text, tier: 'local' });
        }
        for (const text of ['request.customer.name', 'COUNT(items[.customer.name == "Ada"])', 'steps.managerApproval.approver.role == "manager"']) {
            expect({ text, tier: (await analysis(text)).tier }).toEqual({ text, tier: 'data' });
        }
    });

    test('a plain path, a link path and a nested path', async () => {
        expect((await analysis('request.amount > 1000000')).inputReads).toEqual(['request.amount']);
        expect((await analysis('request.customer.name')).inputReads).toEqual(['request.customer.name']);
        expect((await analysis('steps.managerApproval.comment')).inputReads).toEqual(['steps.managerApproval.comment']);
        // The card's example: one program, two inputs, sorted and with no repeat.
        const both = await analysis('request.amount > 1 AND steps.managerApproval.approver.role == "x" AND request.amount < 9');
        expect(both.inputReads).toEqual(['request.amount', 'steps.managerApproval.approver.role']);
        expect(both.inputs).toEqual(['request', 'steps']);
    });

    test('a read through a filter counts the list and the fields of its rows', async () => {
        expect((await analysis('COUNT(items[.amount > 100])')).inputReads).toEqual(['items', 'items.amount']);
        expect((await analysis('items[.amount > 100].id')).inputReads).toEqual(['items.amount', 'items.id']);
        expect((await analysis('SUM(items.amount)')).inputReads).toEqual(['items.amount']);
        expect((await analysis('COUNT(items[.customer.name == "Ada"])')).inputReads).toEqual(['items', 'items.customer.name']);
    });

    test('a key that is not written ends the path in *', async () => {
        const json = createMinab({ schema: shopSchema(), inputs: { steps: 'JSON', url: 'JSON' } });
        expect((await analysis('let key: TEXT = "a"; steps[key]', json)).inputReads).toEqual(['steps.*']);
        expect((await analysis('steps["managerApproval"].comment', json)).inputReads).toEqual(['steps.managerApproval.comment']);
        expect((await analysis('steps.a.b == url.x', json)).inputReads).toEqual(['steps.a.b', 'url.x']);
        // Past a star nothing is more exact: the star stays the end of the path.
        expect((await analysis('let key: TEXT = "a"; steps[key].comment', json)).inputReads).toEqual(['steps.*']);
    });

    test('a host input used whole is its name, a name that is not an input is no read', async () => {
        const minab = createMinab({ schema: shopSchema(), inputs: { limit: 'INTEGER', url: 'JSON' } });
        expect((await analysis('limit + 1', minab)).inputReads).toEqual(['limit']);
        expect((await analysis('let limit2: INTEGER = 4; limit2', minab)).inputReads).toEqual([]);
        expect((await analysis('{ url }', minab)).inputReads).toEqual(['url']);
    });

    test('a path in a function of the program, or in an argument to a stored function, counts for the program', async () => {
        const double: StoredFunctionDeclaration = { name: 'double', params: [{ name: 'x', type: 'DECIMAL' }], returns: 'DECIMAL', source: 'x * 2', version: 1 };
        const minab = createMinab({ schema: shopSchema(), inputs, storedFunctions: [double] });
        expect((await analysis('double(request.amount)', minab)).inputReads).toEqual(['request.amount']);
        const local = await analysis('fn above(x: DECIMAL): BOOLEAN { x > request.amount } above(1)', minab);
        expect(local.inputReads).toEqual(['request.amount']);
        expect(local.userFunctions).toEqual(['above']);
    });

    test('dependsOn is unchanged: a host record is not a field of `.`', async () => {
        const minab = createMinab({ schema: shopSchema(), ruleContext: { recordTable: 'Order', isFieldRule: false }, inputs: { request: '#Order' } });
        const program = await minab.prepare('request.customer.name == "Ada" AND request.status == "open" AND .status == "open"');
        expect(program.diagnostics).toEqual([]);
        expect(program.analysis.recordFields).toEqual(['status']);
        expect(program.analysis.dependencies).toEqual(['status']);
        expect(program.dependsOn('customer')).toBe(false);
        expect(program.dependsOn('status')).toBe(true);
        // A link read of `.` still depends on its key.
        expect((await minab.prepare('.customer.name == "Ada"')).dependsOn('customer')).toBe(true);
    });

    test('a flat object of scalars is analysed as before, and now also lists its path', async () => {
        const minab = createMinab({ schema: shopSchema(), inputs: { currentUser: { id: 'TEXT', roles: 'TEXT[]' } } });
        const program = await minab.prepare('currentUser.id == "u" OR "admin" IN currentUser.roles');
        expect(program.analysis.inputs).toEqual(['currentUser']);
        expect(program.analysis.inputReads).toEqual(['currentUser.id', 'currentUser.roles']);
        expect(program.analysis.tier).toBe('local');
    });
});

describe('editor: completion and hover after `request.`, `request.customer.` and `steps.managerApproval.` (Must 7)', () => {
    const host = resolveHostDeclarations({ inputs }, shopSchema());
    const { Minab } = createMinabServices(EmptyFileSystem, shopSchema(), { isFieldRule: false }, { mode: 'production', host });

    async function labels(marked: string): Promise<string[]> {
        const offset = marked.indexOf('|');
        const source = marked.slice(0, offset) + marked.slice(offset + 1);
        const result = await complete(parseDocument(Minab, source), offset);
        return result.items.filter(i => i.kind === 'column').map(i => i.label);
    }

    test('the columns of the table, of the table a link goes to, and the fields of an object', async () => {
        expect(await labels('request.|')).toEqual(expect.arrayContaining(['id', 'amount', 'status', 'customer', 'customerKey']));
        expect(await labels('request.customer.|')).toEqual(expect.arrayContaining(['id', 'name']));
        expect(await labels('steps.managerApproval.|')).toEqual(expect.arrayContaining(['approver', 'comment']));
        expect(await labels('steps.|')).toEqual(['managerApproval']);
        expect(await labels('steps.managerApproval.approver.|')).toEqual(expect.arrayContaining(['name', 'email', 'role']));
        expect(await labels('COUNT(items[.am|')).toEqual(expect.arrayContaining(['amount']));
        expect(await labels('items.|')).toEqual(expect.arrayContaining(['amount', 'status']));
    });

    test('the names of the inputs are listed, and hover says what a part is', async () => {
        const names = (await complete(parseDocument(Minab, 'request.amount'), 0)).items.filter(i => i.kind === 'input');
        expect(names.map(i => i.label).sort()).toEqual(['items', 'request', 'steps', 'vars']);
        const at = (marked: string) => {
            const offset = marked.indexOf('|');
            return hover(parseDocument(Minab, marked.slice(0, offset) + marked.slice(offset + 1)), offset)?.contents;
        };
        expect(at('request.am|ount')).toContain('**type** `DECIMAL`');
        expect(at('request.customer.na|me')).toContain('column of `Customer`');
        expect(at('steps.managerApproval.com|ment')).toContain('**type** `TEXT?`');
        expect(at('re|quest.amount')).toContain('an input of the host');
    });
});

describe('the showcase (docs/showcase.md, section 15)', () => {
    const showcase = readFileSync(new URL('../docs/showcase.md', import.meta.url), 'utf8');
    const first = 'request.amount > 1000000 AND steps.managerApproval.approver.role == "manager"';
    const second = 'COUNT(items[.amount > 100]) > 1 AND request.customer.name != "Ada"';

    test('the two examples are written as tested, and say what the text says', async () => {
        for (const text of [first, second]) {
            expect(showcase).toContain('```\n' + text + '\n```');
            const program = await shop().prepare(text);
            expect({ text, diagnostics: program.diagnostics }).toEqual({ text, diagnostics: [] });
            expect(program.resultType).toBe('BOOLEAN');
            expect(program.analysis.tier).toBe('data');
        }
        expect((await shop().prepare(second)).analysis.inputReads).toEqual(['items', 'items.amount', 'request.customer.name']);
        expect(showcase).toContain("`['items', 'items.amount', 'request.customer.name']`");
    });

    test('and they run', async () => {
        const fixture = new FixtureDirectory({ users: [{ id: 'usr_1', name: 'Sara', role: 'manager' }], groups: [], routes: [], specialUsers: {} });
        try {
            const steps = { managerApproval: { approver: 'usr_1', comment: null } };
            const big = { ...orders[2], amount: 2000000 };
            const one = await (await shop().prepare(first)).run({ hostInputs: { request: big, steps } }, { directory: fixture });
            expect(one).toMatchObject({ ok: true, value: true });
            const { port } = fakeData([{ value: 'Grace' }]);
            const two = await (await shop().prepare(second)).run({ hostInputs: { request: orders[1], items: orders } }, { data: port });
            expect(two).toMatchObject({ ok: true, value: true });
        } finally {
            fixture.close();
        }
    });
});
