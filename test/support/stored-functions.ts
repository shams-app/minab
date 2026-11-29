import { parseConfig } from '../../src/host/config.js';
import type { MinabSchema } from '../../src/language/schema.js';
import type { StoredFunctionDeclaration } from '../../src/runtime/index.js';

/** Invoices and customers, for the stored function tests (flows WFC.1). */
export function invoiceSchema(): MinabSchema {
    const { schema } = parseConfig({
        schema: {
            tables: [
                { name: 'Customer', primaryKey: 'id', columns: { id: 'INTEGER', name: 'TEXT', vip: 'BOOLEAN' } },
                {
                    name: 'Invoice',
                    primaryKey: 'id',
                    columns: {
                        id: 'INTEGER',
                        net: 'DECIMAL',
                        total: 'DECIMAL',
                        rate: 'INTEGER',
                        title: 'TEXT',
                        issuedOn: 'DATE',
                        customer: { ref: 'Customer', foreignKey: 'customer_id' }
                    }
                }
            ]
        }
    });
    return { ...schema, version: 'invoices-1' };
}

/** The card's example: the VAT of an amount at a rate, rounded to a whole number. */
export const vatOf: StoredFunctionDeclaration = {
    name: 'vatOf',
    params: [
        { name: 'amount', type: 'DECIMAL' },
        { name: 'rate', type: 'INTEGER' }
    ],
    returns: 'DECIMAL',
    source: 'ROUND(amount * rate / 100, 0)',
    version: 3
};
