import type { BrainEngine } from '../core/engine.ts';
import { loadConfig } from '../core/config.ts';
import { operationsByName } from '../core/operations.ts';
import type { OperationContext } from '../core/ops/contract.ts';
import { sqlQueryForEngine } from '../core/sql-query.ts';

export interface GeneralRequest {
  slug?: string;
  q?: string;
  offset: number;
}

/** A fixed remote read scope, with no device, membership, workspace or write credentials. */
export function generalCatalog(engine: BrainEngine, source: string) {
  const sql = sqlQueryForEngine(engine);
  return async ({ slug, q, offset }: GeneralRequest) => {
    const live = await sql`SELECT id FROM sources WHERE id = ${source} AND NOT COALESCE(archived, false)`;
    if (!live.length) throw new Error('General catalog unavailable');
    const ctx: OperationContext = {
      engine, config: loadConfig() ?? { engine: 'postgres' }, logger: console,
      dryRun: false, remote: true, transport: 'http', sourceId: source,
      auth: { token: '', clientId: 'general-browser', scopes: ['read'], member: null,
        sourceId: source, allowedSources: [source], boundSlugPrefixes: ['capabilities/'] },
    };
    const op = slug ? 'get_page' : q ? 'query' : 'list_pages';
    const params = slug ? { slug, include_content: true } : q
      ? { query: q, types: ['agent-capability'], expand: false, limit: 50, offset }
      : { type: 'agent-capability', limit: 50, offset };
    const result = await operationsByName[op].handler(ctx, { ...params, source_id: source });
    const rows = Array.isArray(result) ? result : (result as { results?: unknown[] })?.results;
    const entries = [];
    for (const item of slug ? [result] : rows ?? []) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (row.source_id !== source || row.type !== 'agent-capability' || typeof row.slug !== 'string'
          || !row.slug.startsWith('capabilities/') || (slug && row.slug !== slug)) continue;
      entries.push({ slug: row.slug, title: row.title, type: row.type, source_id: source,
        ...(slug ? { content: row.content, revision: row.revision } : {}) });
    }
    return slug ? entries[0] ?? null : { results: entries };
  };
}
