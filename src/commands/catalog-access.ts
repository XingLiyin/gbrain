import type { SqlQuery } from '../core/sql-query.ts';
import { rescopeOAuthClient } from '../core/grants/rescope.ts';
import { catalogGrants, type CatalogSources } from './catalog-sources.ts';

/** Called only from verified enrollment or explicit local operator reconciliation. */
export async function bindCatalogMember(sql: SqlQuery, slug: string, client: string) {
  const member = 'cowork-' + slug;
  await sql`INSERT INTO access_members (id) VALUES (${member}) ON CONFLICT (id) DO NOTHING`;
  const rows = await sql`
    UPDATE oauth_clients c SET member_id = ${member}
    WHERE c.client_id = ${client} AND c.source_id = ${'cap-' + slug}
      AND c.deleted_at IS NULL AND (c.member_id IS NULL OR c.member_id = ${member})
      AND EXISTS (SELECT 1 FROM access_members m WHERE m.id = ${member}
        AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL)
    RETURNING client_id`;
  if (rows.length !== 1) throw new Error('Cannot bind catalog member');
}

/** Operator-approved upgrade of one verified user/Cowork. No secret rotation or retired devices. */
export async function reconcileCatalog(sql: SqlQuery, config: CatalogSources, slug: string, revoke: boolean) {
  const devices = await sql`
    SELECT u.cowork_id, c.client_id, c.federated_read FROM provision_users u
    JOIN provision_devices d ON d.user_id = u.netcowork_user_id
    JOIN oauth_clients c ON c.client_id = d.client_id
    WHERE u.slug = ${slug} AND u.business_user_id IS NOT NULL AND u.cowork_id IS NOT NULL
      AND d.retired_at IS NULL AND c.deleted_at IS NULL AND c.source_id = ${'cap-' + slug}
    ORDER BY c.client_id FOR UPDATE OF c`;
  if (!devices.length) throw new Error('No active Cowork devices for this slug');
  for (const row of devices) {
    const client = String(row.client_id);
    const teams = revoke ? [] : catalogGrants(config, String(row.cowork_id));
    if (!revoke) {
      if (!teams.length) throw new Error('No catalog configured');
      for (const source of teams) {
        const live = await sql`SELECT id FROM sources WHERE id = ${source} AND NOT COALESCE(archived, false)`;
        if (!live.length) throw new Error('Catalog missing or archived: ' + source);
      }
      await bindCatalogMember(sql, slug, client);
    }
    const current: string[] = Array.isArray(row.federated_read) ? row.federated_read : [];
    const workspaces = current.filter(id => id.startsWith('ws-' + slug + '-'));
    const target = [...new Set(['cap-' + slug, ...workspaces, ...teams])];
    if (target.length !== current.length || target.some(id => !current.includes(id))) {
      await rescopeOAuthClient(sql, client, { federatedRead: target });
    }
  }
  return devices.length;
}
