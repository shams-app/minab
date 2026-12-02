/**
 * Flows WFC.4 — the wire format and the browser worker for host inputs that follow the schema: a record of a table, a
 * list of records, objects inside objects and users. The language side is in `host-inputs-schema.test.ts`.
 */

import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, test } from 'vitest';
import { createWorkerMinab, type WorkerMinab } from '../src/browser/index.js';
import { decodeHostInput, decodeInputs, encodeHostInput, encodeInputs, type InputTypes } from '../src/browser/protocol.js';
import { serveMinab } from '../src/browser/worker.js';
import { parseConfig } from '../src/host/config.js';
import type { MinabSchema } from '../src/language/schema.js';
import { Big } from '../src/language/values.js';
import { createMinab, type DataPort, type HostInputType } from '../src/runtime/index.js';

function shopSchema(): MinabSchema {
    const { schema } = parseConfig({
        schema: {
            tables: [
                { name: 'Customer', primaryKey: 'id', columns: { id: 'UUID', name: 'TEXT' } },
                {
                    name: 'Order',
                    primaryKey: 'id',
                    columns: {
                        id: 'UUID',
                        amount: 'DECIMAL',
                        placedAt: 'DATETIME?',
                        status: 'TEXT?',
                        customer: { ref: 'Customer', nullable: true, foreignKey: 'customer' },
                        customerKey: { type: 'UUID?', sqlName: 'customer' }
                    }
                }
            ]
        }
    });
    return { ...schema, version: 'shop-wire' };
}

const inputs: Record<string, HostInputType> = {
    request: '#Order',
    items: '#Order[]',
    steps: { managerApproval: { approver: 'USER', comment: 'TEXT?' } },
    vars: { total: 'DECIMAL' }
};

const types = (): InputTypes => ({ schema: shopSchema(), inputs, ruleContext: { isFieldRule: false } });

const order = {
    id: 'o-2',
    amount: new Big('150.25'),
    placedAt: new Date('2026-12-01T10:00:00Z'),
    status: 'open',
    customerKey: 'c-1',
    customer: { id: 'c-1', name: 'Ada' }
};

describe('the wire format of the new shapes (Must 6)', () => {
    test('a record of a table: scalar columns by their types, links as the host gave them', () => {
        const wire = encodeHostInput(order, '#Order', shopSchema());
        // A decimal is its text, a date-time its ISO text, the link object crosses loosely.
        expect(wire).toEqual({
            id: 'o-2',
            amount: '150.25',
            placedAt: '2026-12-01T10:00:00.000Z',
            status: 'open',
            customerKey: 'c-1',
            customer: { id: 'c-1', name: 'Ada' }
        });
        const back = decodeHostInput(wire, '#Order', shopSchema()) as Record<string, unknown>;
        expect(back.amount).toBeInstanceOf(Big);
        expect(String(back.amount)).toBe('150.25');
        expect(back.placedAt).toBeInstanceOf(Date);
        expect(back.customer).toEqual({ id: 'c-1', name: 'Ada' });
    });

    test('a list of records, a nested object and a user by id', () => {
        const items = encodeHostInput([order, null], '#Order[]', shopSchema());
        expect((items as unknown[])[1]).toBeNull();
        expect((items as { amount: string }[])[0].amount).toBe('150.25');
        const decoded = decodeHostInput(items, '#Order[]', shopSchema()) as Record<string, unknown>[];
        expect(decoded[0].amount).toBeInstanceOf(Big);

        const steps = { managerApproval: { approver: 'usr_1', comment: null } };
        expect(encodeHostInput(steps, inputs.steps, shopSchema())).toEqual(steps);
        expect(decodeHostInput(steps, inputs.steps, shopSchema())).toEqual(steps);
        expect(encodeHostInput({ who: ['usr_1', 'usr_2'] }, { who: 'USER[]' }, shopSchema())).toEqual({ who: ['usr_1', 'usr_2'] });
    });

    test('a value of the wrong kind or a key that is not declared is wire.invalidValue, as for a flat object', () => {
        expect(() => encodeHostInput('x', '#Order', shopSchema())).toThrow(/invalid|JSON/i);
        expect(() => encodeHostInput({ managerApproval: { approver: 'u', nope: 1 } }, inputs.steps, shopSchema())).toThrow();
        expect(() => encodeHostInput({ amount: new Big('1') }, '#Order[]', shopSchema())).toThrow();
        expect(() => encodeHostInput({ a: 1, b: 2 }, { a: 'INTEGER' }, shopSchema())).toThrow();
    });

    test('encodeInputs and decodeInputs carry every declared input and leave an undeclared name loose', () => {
        const wire = encodeInputs(
            { hostInputs: { request: order, items: [order], steps: { managerApproval: { approver: 'u', comment: 'ok' } }, extra: new Big('2') } },
            types()
        );
        expect(wire.hostInputs?.extra).toBe('2');
        const back = decodeInputs(wire, types());
        expect(String((back.hostInputs?.request as { amount: unknown }).amount)).toBe('150.25');
        expect(((back.hostInputs?.items as unknown[])[0] as { amount: unknown }).amount).toBeInstanceOf(Big);
        expect(back.hostInputs?.steps).toEqual({ managerApproval: { approver: 'u', comment: 'ok' } });
    });

    test('an object of objects of scalar words is one typed record, like a flat one: same error for a key that is not declared', () => {
        const nested = { a: { b: { total: 'DECIMAL' } } } as const;
        const wire = encodeHostInput({ a: { b: { total: new Big('2.5') } } }, nested, shopSchema());
        expect(wire).toEqual({ a: { b: { total: '2.5' } } });
        expect(String((decodeHostInput(wire, nested, shopSchema()) as { a: { b: { total: unknown } } }).a.b.total)).toBe('2.5');
        // A missing object stays null here, and the run says `eval.missingInput` (as for a flat object).
        expect(encodeHostInput({ a: null }, nested, shopSchema())).toEqual({ a: null });
        expect(() => encodeHostInput({ a: { b: { total: new Big('2.5') } }, extra: 1 }, nested, shopSchema())).toThrow(/not a valid record/);
    });

    test('a flat object of scalar words crosses exactly as before', () => {
        const flat: InputTypes = { schema: shopSchema(), inputs: { currentUser: { id: 'TEXT', score: 'DECIMAL' } }, ruleContext: { isFieldRule: false } };
        const wire = encodeInputs({ hostInputs: { currentUser: { id: 'u', score: new Big('1.5') } } }, flat);
        expect(wire.hostInputs).toEqual({ currentUser: { id: 'u', score: '1.5' } });
        expect(() => encodeInputs({ hostInputs: { currentUser: { id: 'u', other: 1 } } }, flat)).toThrow();
    });
});

describe('the browser worker answers like the main thread (Must 6, scenario 7)', () => {
    const opened: WorkerMinab[] = [];
    afterEach(() => {
        for (const minab of opened.splice(0)) minab.dispose();
    });

    function worker() {
        const { port1, port2 } = new MessageChannel();
        const server = serveMinab(port2 as never, {});
        const minab = createWorkerMinab({ worker: () => port1 as never, schema: shopSchema(), inputs });
        opened.push(minab);
        return {
            minab,
            close() {
                minab.dispose();
                server.close();
                port1.close();
                port2.close();
            }
        };
    }

    const local = () => createMinab({ schema: shopSchema(), inputs });

    test('typing, tier and the parts a program reads are the same', async () => {
        const { minab, close } = worker();
        try {
            for (const text of [
                'request.amount > 1000000',
                'request.customer.name',
                'request.ammount > 1',
                'steps.managerApproval.comment',
                'steps.financeApproval.comment',
                'COUNT(items[.amount > 100])'
            ]) {
                const remote = await minab.prepare(text);
                const main = await local().prepare(text);
                expect({
                    text,
                    codes: remote.diagnostics.map(d => d.code),
                    type: remote.resultType,
                    tier: remote.analysis.tier,
                    reads: remote.analysis.inputReads
                }).toEqual({
                    text,
                    codes: main.diagnostics.map(d => d.code),
                    type: main.resultType,
                    tier: main.analysis.tier,
                    reads: main.analysis.inputReads
                });
            }
            expect((await minab.prepare('steps.managerApproval.comment')).analysis.inputReads).toEqual(['steps.managerApproval.comment']);
            expect((await minab.prepare('request.customer.name')).analysis.tier).toBe('data');
        } finally {
            close();
        }
    });

    test('a run crosses the wire: a record, a list, a nested value, and a link read through the main thread data port', async () => {
        const { minab, close } = worker();
        try {
            const orders = [order, { ...order, id: 'o-3', amount: new Big('50') }, { ...order, id: 'o-4', amount: new Big('400') }];
            const run = async (text: string, hostInputs: Record<string, unknown>, data?: DataPort) =>
                await (await minab.prepare(text)).run({ hostInputs }, { data });
            expect(await run('request.amount > 100', { request: order })).toMatchObject({ ok: true, value: true });
            expect(await run('COUNT(items[.amount > 100])', { items: orders })).toMatchObject({ ok: true, value: 2 });
            expect(await run('steps.managerApproval.comment', { steps: { managerApproval: { approver: 'u', comment: 'fine' } } })).toMatchObject({
                ok: true,
                value: 'fine'
            });
            const calls: unknown[][] = [];
            const data: DataPort = {
                execute: query => {
                    calls.push(query.params);
                    return Promise.resolve([{ value: 'Ada' }]);
                }
            };
            expect(await run('request.customer.name', { request: order }, data)).toMatchObject({ ok: true, value: 'Ada' });
            expect(calls).toHaveLength(1);
            expect(calls[0]).toContain('c-1');
            // A missing part of the value is the same run error, with the path.
            expect(await run('steps.managerApproval.comment', { steps: {} })).toMatchObject({
                ok: false,
                error: { code: 'eval.missingInput', params: { name: 'steps', path: 'steps.managerApproval' } }
            });
            // A value that does not fit its declaration is a wire error, not a crash.
            expect(await run('request.amount', { request: 'x' })).toMatchObject({ ok: false, error: { code: 'wire.invalidValue' } });
        } finally {
            close();
        }
    });
});
