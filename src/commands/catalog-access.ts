import type { SqlQuery } from '../core/sql-query.ts';
import { rescopeOAuthClient } from '../core/grants/rescope.ts';
import { catalogGrants, type CatalogSources } from './catalog-sources.ts';
import { ProvisionRegistry } from '../core/provision-registry.ts';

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
