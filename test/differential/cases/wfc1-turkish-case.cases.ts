import { ITEM_SCHEMA as schema, type DifferentialCase } from '../harness.js';

/**
 * Flows WFC.1: `UPPER(text, "tr")` and `LOWER(text, "tr")` use the Turkish letters: `i` ↔ `İ` and `ı` ↔ `I`. Without
 * the language the meaning is the same as before. The words use only ASCII letters and the four Turkish ones, because
 * a database in the `C` locale maps no other non-ASCII letter (a known difference, spec §5.3.1).
 */
const on = (name: string, expr: string, s: string, expect: unknown, ci = 'x'): DifferentialCase => ({
    name,
    schema,
    record: { id: 1, s, ci },
    expr,
    expect
});

export const cases: DifferentialCase[] = [
    on('UPPER tr: i becomes İ', 'UPPER(.s, "tr")', 'istanbul', 'İSTANBUL'),
    on('UPPER tr: ı becomes I', 'UPPER(.s, "tr")', 'ılık', 'ILIK'),
    on('UPPER tr: İ and I stay', 'UPPER(.s, "tr")', 'İzmir Iraq', 'İZMİR IRAQ'),
    on('LOWER tr: I becomes ı', 'LOWER(.s, "tr")', 'ISPARTA', 'ısparta'),
    on('LOWER tr: İ becomes i', 'LOWER(.s, "tr")', 'İZMİR', 'izmir'),
    on('LOWER tr: i and ı stay', 'LOWER(.s, "tr")', 'ilık', 'ilık'),
    on('UPPER without a language keeps its meaning', 'UPPER(.s)', 'istanbul', 'ISTANBUL'),
    on('LOWER without a language keeps its meaning', 'LOWER(.s)', 'ISPARTA', 'isparta'),
    on('a CITEXT value stays CITEXT and compares without case', 'UPPER(.ci, "tr") == "İSTANBUL"', 'x', true, 'istanbul'),
    on('in a comparison', 'UPPER(.s, "tr") == "DİYARBAKIR"', 'diyarbakır', true)
];
