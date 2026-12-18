import { homedir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { registerProvisionRoute } from './provision-endpoint.ts';
import { bindCatalogMember, syncCatalogIdentity } from './catalog-access.ts';
import { configuredIdentity } from './substrate-identity.ts';
import { catalogSources, type CatalogSources } from './catalog-sources.ts';
import { generalCatalog } from './general-catalog.ts';
import { resolveSubstrateBaseUrl, resolveSubstrateTLS } from './substrate-authorization.ts';
import { ProvisionRegistry } from '../core/provision-registry.ts';
import { provisionOperations, publicGitEndpoint } from './provision.ts';
import type { Express } from 'express';
import type { BrainEngine } from '../core/engine.ts';
import type { GBrainOAuthProvider } from '../core/oauth-provider.ts';
import { sqlQueryForEngine, type SqlQuery } from '../core/sql-query.ts';

/** Validate the existing device grant in one snapshot. Never create, rotate or restore grants on read. */
export function catalogAccess(sql: SqlQuery, config?: string | CatalogSources) {
  return async (userId: string, coworkId: string, deviceId: string, fingerprint: string) => {
    const general = typeof config === 'object' ? config.general : undefined;
    const team = typeof config === 'object' ? config.coworkers.get(coworkId) ?? config.legacy : config;
    const primary = team ?? general;
    if (!coworkId || !primary || (team && (!/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/.test(team)
        || /^(cap|ws)-/.test(team)))) return null;
    const rows = await sql`
      SELECT u.slug, c.client_id FROM provision_users u
      JOIN provision_devices d ON d.user_id = u.netcowork_user_id
      JOIN oauth_clients c ON c.client_id = d.client_id
      JOIN access_members m ON m.id = c.member_id
      JOIN sources t ON t.id = ${primary}
      JOIN sources g ON g.id = ${general ?? primary}
      JOIN sources p ON p.id = c.source_id
      WHERE u.business_user_id = ${userId} AND u.cowork_id = ${coworkId}
        AND d.device_id = ${deviceId} AND d.pubkey_fp = ${fingerprint} AND d.retired_at IS NULL
        AND c.source_id = 'cap-' || u.slug AND c.source_id = ANY(c.federated_read)
        AND t.id = ANY(c.federated_read) AND (to_jsonb(c)->>'deleted_at') IS NULL
        AND g.id = ANY(c.federated_read) AND NOT COALESCE(g.archived, false)
        AND NOT COALESCE(t.archived, false) AND NOT COALESCE(p.archived, false)
        AND m.id = u.cowork_id || '-' || u.username AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
    `;
    if (rows.length !== 1) return null;
    return { slug: String(rows[0].slug), clientId: String(rows[0].client_id),
      team: team ?? null, ...(general ? { general } : {}) };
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
  const catalogs = catalogSources();
  const provisionHost = process.env.GBRAIN_GITOLITE_HOST || 'git@localhost';
  const provisionAdminKey = process.env.GBRAIN_GITOLITE_ADMIN_SSH_KEY
    || pathJoin(homedir(), '.ssh', 'gbrain-admin');

  const operations = provisionOperations(engine, oauthProvider, provisionRegistry);
  operations.clientOps.bindMember = (slug, client) => bindCatalogMember(sql, slug, client);
  registerProvisionRoute(app, {
    substrateBaseUrl,
    substrateTLS: resolveSubstrateTLS(substrateBaseUrl),
    registry: provisionRegistry,
    lookupIdentity: configuredIdentity(),
    syncIdentity: (user, cowork, username, device) => engine.transaction(tx =>
      syncCatalogIdentity(sqlQueryForEngine(tx), user, cowork, username, device)),
    catalogs,
    browseGeneral: catalogs.general ? generalCatalog(engine, catalogs.general) : undefined,
    catalogAccess: catalogAccess(sql, catalogs),
    ...operations,
    ...publicGitEndpoint(provisionHost),
    adminUrl: process.env.GBRAIN_GITOLITE_ADMIN_URL || `${provisionHost}:gitolite-admin`,
    workDir: process.env.GBRAIN_GITOLITE_ADMIN_DIR || pathJoin(homedir(), '.gbrain', 'gitolite-admin'),
    gbrainUrl: process.env.GBRAIN_PUBLIC_URL || publicUrl || undefined,
    hostKeyPath: process.env.GBRAIN_SERVER_HOST_KEY || '/etc/ssh/ssh_host_ed25519_key.pub',
    gitEnv: { GIT_SSH_COMMAND: `ssh -i "${provisionAdminKey}" -o BatchMode=yes` },
    rateLimit: oauthTokenRateLimit,
  });
}
