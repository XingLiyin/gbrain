/** Netlive catalog discovery and grant resolution. Ordinary GBrain sources are not catalog sources. */
import { sqlQueryForEngine, type SqlQuery } from '../core/sql-query.ts';
import type { BrainEngine } from '../core/engine.ts';
import { addSource } from '../core/sources-ops.ts';
import { rescopeOAuthClient } from '../core/grants/rescope.ts';

export interface CatalogSources {
  general?: string;
  coworkers: ReadonlyMap<string, string>;
}

export function configuredGeneralSource(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const general = env.GBRAIN_CATALOG_GENERAL_SOURCE || undefined;
  if (general && (!/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/.test(general)
      || /^(?:ws-|cap-|default$)/.test(general))) throw new Error('Invalid or reserved catalog source');
  return general;
}

export function catalogRepoSource(repo: string, general?: string): string | undefined {
  if (repo === 'general') return general;
  const match = /^cowork\/([a-z0-9](?:[a-z0-9-]{0,25}[a-z0-9])?)$/.exec(repo);
  if (!match || match[1] === 'general') return undefined;
  const id = 'team-' + match[1];
  return id === general ? undefined : id;
}

/** Append this Cowork's new source to its enrolled, currently active devices. */
async function grantCoworkSource(sql: SqlQuery, cowork: string, source: string, newlyAvailable: boolean) {
  // Enrollment and explicit catalog revocation both lock the personal source first.
  // On first registration, lock even owners without active devices so concurrent enrollment
  // cannot miss the new source. Repeated registration only locks devices missing the grant.
  if (newlyAvailable) {
    await sql`SELECT p.id FROM provision_users u JOIN sources p ON p.id = 'cap-' || u.slug
      WHERE u.cowork_id = ${cowork} AND u.business_user_id IS NOT NULL
      ORDER BY p.id FOR UPDATE OF p`;
  }

  const devices = await sql`
    SELECT c.client_id, c.federated_read
    FROM provision_devices d JOIN provision_users u ON u.netcowork_user_id = d.user_id
    JOIN oauth_clients c ON c.client_id = d.client_id AND c.source_id = 'cap-' || u.slug
    JOIN sources p ON p.id = c.source_id
    JOIN access_members m ON m.id = c.member_id AND m.id = u.cowork_id || '-' || u.username
    JOIN access_group_members gm ON gm.member_id = m.id AND gm.group_id = 'cowork-' || u.cowork_id
    WHERE u.cowork_id = ${cowork} AND u.business_user_id IS NOT NULL
      AND d.retired_at IS NULL AND c.deleted_at IS NULL
      AND c.source_id = ANY(c.federated_read) AND COALESCE(c.source_grant, '') <> 'none'
      AND NOT (${source} = ANY(c.federated_read))
      AND NOT COALESCE(p.archived, false) AND p.config->>'netlive_catalog_revoked' IS DISTINCT FROM 'true'
      AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
    ORDER BY p.id, c.client_id FOR UPDATE OF p, c FOR SHARE OF d, u, m, gm`;
  for (const device of devices) {
    await rescopeOAuthClient(sql, String(device.client_id), {
      federatedRead: [...(device.federated_read as string[]), source],
    });
  }
}

/** Register only the dedicated Netlive checkout, never attach an unrelated source. */
export async function registerCatalogSource(engine: BrainEngine, id: string, dir: string, repo: string, dryRun: boolean) {
  return engine.transaction(async tx => {
    const sql = sqlQueryForEngine(tx);
    const find = () => sql`SELECT local_path, archived, config->>'federated' AS federated,
      config->>'netlive_catalog_repo' AS repo, config->>'netlive_catalog_available' AS available
      FROM sources WHERE id = ${id} FOR UPDATE`;
    let [row] = await find();
    if (!row) {
      // addSource can attach a path to an existing pathless source. Prevent a concurrent
      // source creation from turning this registration into an attachment.
      await tx.executeRaw('LOCK TABLE sources IN SHARE ROW EXCLUSIVE MODE');
      [row] = await find();
    }
    if (row && (row.local_path !== dir || row.archived || row.federated !== 'false' || row.repo !== repo)) {
      throw new Error('Catalog source path, repository or visibility mismatch');
    }
    if (!row) await addSource(tx, { id, localPath: dir, federated: false });
    if (!row || (!dryRun && row.available !== "true")) {
      await sql`UPDATE sources SET config = COALESCE(config, '{}'::jsonb)
        || jsonb_build_object('netlive_catalog_repo', ${repo}::text, 'netlive_catalog_available', ${!dryRun}::boolean)
        WHERE id = ${id}`;
    }
    if (!dryRun && repo.startsWith('cowork/') && catalogRepoSource(repo) === id) {
      await grantCoworkSource(sql, repo.slice('cowork/'.length), id, !row || row.available !== 'true');
    }
    return row ? 'exists' as const : 'added' as const;
  });
}

/** Only available sources registered by the Netlive Gitolite sync can be granted. */
export async function catalogSources(sql: SqlQuery, general = configuredGeneralSource()): Promise<CatalogSources> {
  const rows = await sql`
    SELECT id, config->>'netlive_catalog_repo' AS repo FROM sources
    WHERE NOT COALESCE(archived, false)
      AND config->>'federated' = 'false' AND config->>'netlive_catalog_available' = 'true'
      AND config->>'netlive_catalog_repo' LIKE 'cowork/%'
  `;
  const coworkers = new Map<string, string>();
  for (const row of rows) {
    const repo = String(row.repo);
    if (catalogRepoSource(repo, general) === row.id) coworkers.set(repo.slice('cowork/'.length), String(row.id));
  }
  return { general, coworkers };
}

export function catalogGrants(config: CatalogSources, cowork: string): string[] {
  const team = config.coworkers.get(cowork);
  return [...(team ? [team] : []), ...(config.general ? [config.general] : [])];
}
