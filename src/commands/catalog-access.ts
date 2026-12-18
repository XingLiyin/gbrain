import { sqlQueryForEngine, type SqlQuery } from '../core/sql-query.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { AuthInfo } from '../core/ops/contract.ts';
import type { ToolResult } from '../mcp/dispatch.ts';
import { hasScope } from '../core/scope.ts';
import { rescopeOAuthClient } from '../core/grants/rescope.ts';
import { catalogGrants, catalogRepoSource, catalogSources, type CatalogSources } from './catalog-sources.ts';
import { ProvisionRegistry, type UpsertDeviceInfo } from '../core/provision-registry.ts';

export class IdentityConflict extends Error {}
export type SyncDevice = { id: string; fingerprint: string };

/** Caller owns a transaction. A login can update existing devices but cannot enroll one. */
export async function syncCatalogIdentity(sql: SqlQuery, user: string, cowork: string, username: string,
  device?: SyncDevice): Promise<string> {
  // Reserve the slug and claim its member together. An empty username is never committed.
  if (!device) await new ProvisionRegistry({ sql }).resolveCoworkSlug(user, cowork, '');
  const [owner] = await sql`
    SELECT netcowork_user_id, username, slug FROM provision_users
    WHERE business_user_id = ${user} AND cowork_id = ${cowork} FOR UPDATE`;
  if (!owner) throw new IdentityConflict();
  const slug = String(owner.slug);
  const previous = owner.username ? cowork + '-' + owner.username : null;
  const member = cowork + '-' + username;
  const group = 'cowork-' + cowork;
  const devices = await sql`
    SELECT d.device_id, d.pubkey_fp, c.member_id, c.source_id, c.client_id
    FROM provision_devices d JOIN oauth_clients c ON c.client_id = d.client_id
    WHERE d.user_id = ${String(owner.netcowork_user_id)} AND d.retired_at IS NULL AND c.deleted_at IS NULL
    ORDER BY c.client_id FOR UPDATE OF d, c`;
  if (device && !devices.some(row => row.device_id === device.id && row.pubkey_fp === device.fingerprint)) {
    throw new IdentityConflict();
  }
  if (devices.some(row => row.member_id !== previous || row.source_id !== 'cap-' + slug)) {
    throw new IdentityConflict();
  }
  if (previous) {
    const live = await sql`SELECT id FROM access_members WHERE id = ${previous}
      AND disabled_at IS NULL AND tombstoned_at IS NULL FOR UPDATE`;
    if (!live.length) throw new IdentityConflict();
  }
  if (previous !== member) {
    // An existing ID could belong to another person or be a retired work number.
    const added = await sql`INSERT INTO access_members (id) VALUES (${member})
      ON CONFLICT DO NOTHING RETURNING id`;
    if (!added.length) throw new IdentityConflict();
    if (previous) {
      await sql`UPDATE access_group_members SET member_id = ${member} WHERE member_id = ${previous}`;
      await sql`UPDATE access_members SET disabled_at = now(), updated_at = now() WHERE id = ${previous}`;
      await sql`UPDATE oauth_clients c SET member_id = ${member} FROM provision_devices d
        WHERE d.user_id = ${String(owner.netcowork_user_id)} AND d.retired_at IS NULL
          AND c.client_id = d.client_id AND c.deleted_at IS NULL AND c.member_id = ${previous}`;
    }
    await sql`UPDATE provision_users SET username = ${username} WHERE slug = ${slug}`;
  }
  await sql`INSERT INTO access_groups (id) VALUES (${group}) ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO access_group_members (group_id, member_id)
    VALUES (${group}, ${member}) ON CONFLICT DO NOTHING`;
  return slug;
}

/** Called only from verified enrollment or explicit local operator reconciliation. */
export async function bindCatalogMember(sql: SqlQuery, slug: string, client: string) {
  const rows = await sql`
    UPDATE oauth_clients c SET member_id = m.id
    FROM provision_users u JOIN access_members m ON m.id = u.cowork_id || '-' || u.username
    WHERE c.client_id = ${client} AND c.source_id = ${'cap-' + slug}
      AND u.slug = ${slug} AND u.business_user_id IS NOT NULL
      AND c.deleted_at IS NULL AND (c.member_id IS NULL OR c.member_id = m.id)
      AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
    RETURNING c.client_id`;
  if (rows.length !== 1) throw new Error('Cannot bind catalog member');
}

async function lockPersonalCatalog(sql: SqlQuery, slug: string) {
  const [source] = await sql`SELECT archived, config->>'netlive_catalog_revoked' AS revoked
    FROM sources WHERE id = ${'cap-' + slug} FOR UPDATE`;
  if (!source) throw new IdentityConflict();
  return { revoked: source.revoked === 'true', archived: source.archived === true };
}

/** Finalize HTTP enrollment and its catalog grants in one transaction. */
export async function recordCatalogDevice(sql: SqlQuery, general: string | undefined, slug: string,
  deviceId: string, info: UpsertDeviceInfo) {
  const { revoked, archived } = await lockPersonalCatalog(sql, slug);
  if (archived) throw new IdentityConflict();
  const [row] = await sql`
    SELECT u.cowork_id, c.federated_read FROM provision_users u
    JOIN oauth_clients c ON c.source_id = 'cap-' || u.slug
    JOIN access_members m ON m.id = c.member_id AND m.id = u.cowork_id || '-' || u.username
    JOIN access_group_members gm ON gm.member_id = m.id AND gm.group_id = 'cowork-' || u.cowork_id
    WHERE u.slug = ${slug} AND u.business_user_id IS NOT NULL AND c.client_id = ${info.clientId}
      AND c.deleted_at IS NULL AND c.source_id = ANY(c.federated_read)
      AND COALESCE(c.source_grant, '') <> 'none'
      AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
    FOR UPDATE OF c FOR SHARE OF u, m, gm`;
  if (!row) throw new IdentityConflict();
  const current = Array.isArray(row.federated_read) ? row.federated_read as string[] : [];
  const personal = 'cap-' + slug;
  const workspaces = await sql`SELECT id FROM sources WHERE id LIKE ${'ws-' + slug + '-%'} ORDER BY id`;
  const catalogs = revoked ? [] : catalogGrants(await catalogSources(sql, general), String(row.cowork_id));
  const target = [...new Set([personal, ...workspaces.map(source => String(source.id)), ...catalogs])];
  if (target.length !== current.length || target.some(id => !current.includes(id))) {
    await rescopeOAuthClient(sql, info.clientId, { federatedRead: target });
  }
  await new ProvisionRegistry({ sql }).upsertDeviceBySlug(slug, deviceId, info);
}

function sameCatalogDevice(auth: AuthInfo, refreshed: AuthInfo, cowork: string, op: string): boolean {
  return refreshed.principal?.kind === 'oauth_client' && refreshed.principal.id === auth.clientId
    && refreshed.clientId === auth.clientId && refreshed.sourceId === auth.sourceId
    && refreshed.member?.id === auth.member?.id && !!refreshed.member?.groups.includes('cowork-' + cowork)
    && hasScope(refreshed.scopes, 'read') && refreshed.surface === auth.surface
    && (refreshed.allowedOperations == null || refreshed.allowedOperations.includes(op));
}

/** Resolve a Netlive catalog source denial within the original MCP request. */
export function netliveCatalogMcpResult(engine: BrainEngine, general: string | undefined) {
  const sql = sqlQueryForEngine(engine);

  async function binding(auth: AuthInfo, requested: string[]) {
    const [row] = await sql`
      SELECT u.cowork_id, c.source_id, c.federated_read
      FROM provision_devices d JOIN provision_users u ON u.netcowork_user_id = d.user_id
      JOIN oauth_clients c ON c.client_id = d.client_id
      JOIN sources p ON p.id = c.source_id
      JOIN access_members m ON m.id = c.member_id
      JOIN access_group_members gm ON gm.member_id = m.id AND gm.group_id = 'cowork-' || u.cowork_id
      WHERE c.client_id = ${auth.clientId} AND d.retired_at IS NULL AND c.deleted_at IS NULL
        AND u.business_user_id IS NOT NULL AND c.source_id = 'cap-' || u.slug
        AND c.source_id = ${auth.sourceId ?? null} AND c.source_id = ANY(c.federated_read)
        AND COALESCE(c.source_grant, '') <> 'none' AND NOT COALESCE(p.archived, false)
        AND m.id = ${auth.member?.id ?? null} AND m.id = u.cowork_id || '-' || u.username
        AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL`;
    if (!row) return;
    const cowork = String(row.cowork_id);
    const team = catalogRepoSource('cowork/' + cowork, general);
    if (!team || !auth.member?.groups.includes('cowork-' + cowork)
        || !requested.every(id => id === row.source_id || id === team || id === general || id === 'team-general')) return;
    return { cowork, current: Array.isArray(row.federated_read) ? row.federated_read as string[] : [] };
  }

  return async (auth: AuthInfo, op: string, params: Record<string, unknown> | undefined,
    result: ToolResult, verify: (token: string) => Promise<AuthInfo>,
    retry: (auth: AuthInfo, effectiveParams?: Record<string, unknown>) => Promise<ToolResult>): Promise<ToolResult> => {
    if (!result.isError || !auth.member?.id || auth.principal?.kind !== 'oauth_client'
        || auth.principal.id !== auth.clientId || !params) return result;
    const capabilityRead =
      (op === 'query' && Array.isArray(params.types) && params.types.length === 1 && params.types[0] === 'agent-capability')
      || (op === 'list_pages' && params.type === 'agent-capability' && params.slug_prefix === 'capabilities/cloud-skill/')
      || (op === 'get_page' && typeof params.slug === 'string' && params.slug.startsWith('capabilities/'));
    if (!capabilityRead) return result;
    const requested = [...(Array.isArray(params.source_ids) ? params.source_ids : []),
      ...(typeof params.source_id === 'string' ? [params.source_id] : [])];
    if (!requested.length || !requested.every(id => typeof id === 'string')) return result;
    try {
      const envelope = JSON.parse(result.content[0]?.text ?? '');
      const missingGrant = envelope?.code === 'permission_denied'
        && envelope.message === 'Requested source is outside your granted sources';
      if (!missingGrant && envelope?.code !== 'unknown_source') return result;
      const row = await binding(auth, requested);
      if (!row) return result;
      const changed = envelope?.code === 'unknown_source'
        || requested.some(id => row.current.includes(id) !== (auth.allowedSources?.includes(id) ?? false));
      // The ordinary verified device identity is sufficient for a narrowed read.
      // Reproject OAuth only when the source grant or liveness changed.
      const refreshed = changed ? await verify(auth.token) : auth;
      if (!sameCatalogDevice(auth, refreshed, row.cowork, op)) return result;
      const readable = requested.filter(id => refreshed.allowedSources?.includes(id));
      if (!readable.length) return result;
      refreshed.effectiveSurface = auth.effectiveSurface;
      if (readable.length === requested.length) return await retry(refreshed);
      // A publishing inventory must remain complete. Single-source reads and requests with a scalar
      // source_id must keep their exact source instead of changing the request's intersection.
      if (!Array.isArray(params.source_ids) || params.source_id !== undefined
          || (op !== 'query' && !(op === 'list_pages' && params.include_deleted !== true))) return result;
      return await retry(refreshed, { ...params, source_ids: readable });
    } catch {
      // Preserve the ordinary denial if authorization, verification or retry fails.
      return result;
    }
  };
}

/** Explicit operator reconciliation of one verified user/Cowork. */
export async function reconcileCatalog(sql: SqlQuery, config: CatalogSources, slug: string, revoke: boolean) {
  const { archived } = await lockPersonalCatalog(sql, slug);
  if (archived && !revoke) throw new IdentityConflict();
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
  await sql`UPDATE sources SET config = COALESCE(config, '{}'::jsonb)
    || jsonb_build_object('netlive_catalog_revoked', ${revoke}::boolean) WHERE id = ${'cap-' + slug}`;
  return devices.length;
}
