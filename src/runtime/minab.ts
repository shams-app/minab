/**
 * `createMinab`: the entry of the runtime API (ADR 0002, section 3).
 *
 * Nothing here may touch Node or the DOM. `test/runtime-imports.test.ts`
 * checks the import graph.
 */

import { resolveHostDeclarations } from '../language/host-declarations.js';
import { buildStoredLibrary, checkStoredDeclarations, type StoredFunctionDiagnostic, type StoredLibrary } from '../language/stored-functions.js';
import { DEFAULT_RULE_CONTEXT, type MinabRuleContext, type MinabSchema } from '../language/schema.js';
import { resolveLimits } from './limits.js';
import { LANGUAGE_VERSION, migrate } from './migrate.js';
import { policyRuleContext, ROUTE_PREFIX, type PolicyOptions } from '../policy/profile.js';
import { prepareProgram, refusedByVersion } from './prepare.js';
import { DEFAULT_SERVICE_CACHE_SIZE, ServiceCache } from './service-cache.js';
import type { CacheStats, Minab, MinabOptions, PrepareOptions, PreparedProgram } from './types.js';
import type { ServiceSet } from './service-cache.js';

/** `groupTable` makes a group expression (P1). It names a table of the schema and cannot be combined with a record rule or a field rule. */
function checkGroupContext(context: MinabRuleContext, schema: MinabSchema): void {
    if (context.groupTable === undefined) return;
    if (context.recordTable !== undefined || context.isFieldRule) {
        throw new TypeError('ruleContext.groupTable cannot be combined with recordTable or isFieldRule');
    }
    if (!schema.tables.some(t => t.name === context.groupTable)) {
        throw new TypeError(`ruleContext.groupTable "${context.groupTable}" is not a table of the schema`);
    }
}

export function createMinab(options: MinabOptions): Minab {
    const cache = new ServiceCache(options.serviceCacheSize ?? DEFAULT_SERVICE_CACHE_SIZE, options.mode ?? 'production');
    // Checks the names and the type words now, so a host developer sees a mistake at startup.
    const host = resolveHostDeclarations({ functions: options.functions, inputs: options.inputs }, options.schema);
    // Checks the limits now too: a limit that is not a number above zero throws.
    const limits = resolveLimits(options.limits);
    const defaultContext = options.ruleContext ?? DEFAULT_RULE_CONTEXT;
    const localHostFunctions = new Set([...host.functions.values()].filter(f => f.local).map(f => f.name));
    let disposed = false;
    let counter = 0;
    // Flows WFC.1: the stored functions. The host's mistakes throw now; the library is checked once, when first needed.
    const storedFunctions = [...(options.storedFunctions ?? [])];
    checkStoredDeclarations(storedFunctions);
    let library: Promise<{ library: StoredLibrary; diagnostics: StoredFunctionDiagnostic[] }> | undefined;
    const ensureLibrary = () =>
        (library ??= buildStoredLibrary(cache.get(options.schema, DEFAULT_RULE_CONTEXT, host), storedFunctions, host).catch(error => {
            library = undefined;
            throw error;
        }));
    const withLibrary = async (set: ServiceSet): Promise<ServiceSet> => {
        if (storedFunctions.length > 0) set.services.schema.attachStoredLibrary((await ensureLibrary()).library);
        return set;
    };

    return {
        async prepare(source: string, prepareOptions: PrepareOptions = {}): Promise<PreparedProgram> {
            if (disposed) throw new Error('this Minab runtime was disposed');
            if (typeof source !== 'string') throw new TypeError('prepare needs the program source as a string');
            let ruleContext = prepareOptions.ruleContext ?? defaultContext;
            let policy: { options: PolicyOptions; kind: 'boolean' | 'principal' | 'route' } | undefined;
            if (prepareOptions.profile !== undefined) {
                if (prepareOptions.profile !== 'policy') throw new TypeError(`unknown profile "${String(prepareOptions.profile)}"`);
                const expect = prepareOptions.expect;
                if (expect !== 'boolean' && expect !== 'principal' && expect !== 'route') {
                    throw new TypeError("profile 'policy' needs expect: 'boolean', 'principal' or 'route'");
                }
                policy = { options: prepareOptions.policy ?? {}, kind: expect };
                ruleContext = policyRuleContext(ruleContext, expect, policy.options);
            }
            checkGroupContext(ruleContext, options.schema);
            const set = await withLibrary(cache.get(options.schema, ruleContext, host));
            // One URI for each call: calls may overlap, and a shared URI would make them fight.
            const uri = `minab:///prepared/${counter++}.minab`;
            let text = source;
            const requested = prepareOptions.languageVersion ?? LANGUAGE_VERSION;
            if (!Number.isInteger(requested) || requested < 1) throw new TypeError('languageVersion must be a whole number of 1 or more');
            if (requested > LANGUAGE_VERSION) {
                return refusedByVersion(set, ruleContext.recordTable, limits, {
                    code: 'compat.newerLanguage',
                    params: { requested, supported: LANGUAGE_VERSION }
                });
            }
            if (requested < LANGUAGE_VERSION) {
                const migrated = migrate(source, requested, LANGUAGE_VERSION);
                if (!migrated.ok) {
                    return refusedByVersion(set, ruleContext.recordTable, limits, {
                        code: 'compat.noMigration',
                        params: { from: requested, to: LANGUAGE_VERSION }
                    });
                }
                text = migrated.source;
            }
            // A route body reads its user as `u`: the runtime declares it in front of the source (the checker and the walk know the line).
            const prefix = policy?.kind === 'route' ? ROUTE_PREFIX : '';
            return prepareProgram(
                set,
                uri,
                prefix + text,
                prepareOptions.expect,
                ruleContext.recordTable,
                localHostFunctions,
                limits,
                ruleContext.groupTable,
                options.localDirectory,
                policy && { ...policy, source: text, prefixLength: prefix.length, prefixLines: prefix === '' ? 0 : 1 }
            );
        },
        async libraryDiagnostics(): Promise<StoredFunctionDiagnostic[]> {
            if (disposed) throw new Error('this Minab runtime was disposed');
            if (storedFunctions.length === 0) return [];
            return [...(await ensureLibrary()).diagnostics];
        },
        cacheStats(): CacheStats {
            return { size: cache.size, created: cache.created, hits: cache.hits, openDocuments: cache.openDocuments() };
        },
        dispose(): void {
            disposed = true;
            cache.clear();
        }
    };
}
