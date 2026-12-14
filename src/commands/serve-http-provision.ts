import { homedir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { registerProvisionRoute } from './provision-endpoint.ts';
import { resolveSubstrateBaseUrl, substrateCA } from './substrate-authorization.ts';
import { ProvisionRegistry } from '../core/provision-registry.ts';
import { provisionOperations, publicGitEndpoint } from './provision.ts';
import type { Express } from 'express';
import type { BrainEngine } from '../core/engine.ts';
import type { GBrainOAuthProvider } from '../core/oauth-provider.ts';
import { sqlQueryForEngine, type SqlQuery } from '../core/sql-query.ts';

/** Validate the existing device grant in one snapshot. Never create, rotate or restore grants on read. */
export function catalogAccess(sql: SqlQuery, team?: string) {
  return async (userId: string, coworkId: string, deviceId: string, fingerprint: string) => {
    if (!coworkId || !team || !/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/.test(team)
        || /^(cap|ws)-/.test(team)) return null;
    const rows = await sql`
      SELECT u.slug, c.client_id FROM provision_users u
      JOIN provision_devices d ON d.user_id = u.netcowork_user_id
      JOIN oauth_clients c ON c.client_id = d.client_id
      JOIN access_members m ON m.id = c.member_id
      JOIN sources t ON t.id = ${team}
      JOIN sources p ON p.id = c.source_id
      WHERE u.business_user_id = ${userId} AND u.cowork_id = ${coworkId}
        AND d.device_id = ${deviceId} AND d.pubkey_fp = ${fingerprint} AND d.retired_at IS NULL
        AND c.source_id = 'cap-' || u.slug AND c.source_id = ANY(c.federated_read)
        AND t.id = ANY(c.federated_read) AND (to_jsonb(c)->>'deleted_at') IS NULL
        AND NOT COALESCE(t.archived, false) AND NOT COALESCE(p.archived, false)
        AND m.id = 'cowork-' || u.slug AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
    `;
    if (rows.length !== 1) return null;
    return { slug: String(rows[0].slug), clientId: String(rows[0].client_id), team };
  };
}

export function coworkDeviceActivity(sql: SqlQuery) {
  if (!resolveSubstrateBaseUrl()) return undefined;
  const registry = new ProvisionRegistry({ sql });
  return (id: string) => registry.recordClientActivity(id);
}

export function mountCoworkProvision(app: Express, engine: BrainEngine, oauthProvider: GBrainOAuthProvider,
  publicUrl: string | undefined, oauthTokenRateLimit: { windowMs: number; max: number }): void {
  const substrateBaseUrl = resolveSubstrateBaseUrl();
  if (!substrateBaseUrl) return;
  const sql = sqlQueryForEngine(engine);
  const provisionRegistry = new ProvisionRegistry({ sql });
  const provisionHost = process.env.GBRAIN_GITOLITE_HOST || 'git@localhost';
  const provisionAdminKey = process.env.GBRAIN_GITOLITE_ADMIN_SSH_KEY
    || pathJoin(homedir(), '.ssh', 'gbrain-admin');

  registerProvisionRoute(app, {
    substrateBaseUrl,
    substrateCA: substrateCA(substrateBaseUrl),
    registry: provisionRegistry,
    catalogAccess: catalogAccess(sql, process.env.GBRAIN_CATALOG_TEAM_SOURCE),
    ...provisionOperations(engine, oauthProvider, provisionRegistry),
    ...publicGitEndpoint(provisionHost),
    adminUrl: process.env.GBRAIN_GITOLITE_ADMIN_URL || `${provisionHost}:gitolite-admin`,
    workDir: process.env.GBRAIN_GITOLITE_ADMIN_DIR || pathJoin(homedir(), '.gbrain', 'gitolite-admin'),
    gbrainUrl: process.env.GBRAIN_PUBLIC_URL || publicUrl || undefined,
    hostKeyPath: process.env.GBRAIN_SERVER_HOST_KEY || '/etc/ssh/ssh_host_ed25519_key.pub',
    gitEnv: { GIT_SSH_COMMAND: `ssh -i "${provisionAdminKey}" -o BatchMode=yes` },
    rateLimit: oauthTokenRateLimit,
  });
}
