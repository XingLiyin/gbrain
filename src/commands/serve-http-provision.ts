import { homedir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { registerProvisionRoute } from './provision-endpoint.ts';
import { bindCatalogMember, syncCatalogIdentity, netliveCatalogMcpResult, recordCatalogDevice } from './catalog-access.ts';
import { configuredIdentity } from './substrate-identity.ts';
import { configuredGeneralSource } from './catalog-sources.ts';
import { generalCatalog } from './general-catalog.ts';
import { resolveSubstrateBaseUrl, resolveSubstrateTLS } from './substrate-authorization.ts';
import { ProvisionRegistry } from '../core/provision-registry.ts';
import { provisionOperations, publicGitEndpoint } from './provision.ts';
import type { Express } from 'express';
import type { BrainEngine } from '../core/engine.ts';
import type { GBrainOAuthProvider } from '../core/oauth-provider.ts';
import { sqlQueryForEngine, type SqlQuery } from '../core/sql-query.ts';

export function coworkDeviceActivity(sql: SqlQuery) {
  if (!resolveSubstrateBaseUrl()) return undefined;
  const registry = new ProvisionRegistry({ sql });
  return (id: string) => registry.recordClientActivity(id);
}

export function mountCoworkProvision(app: Express, engine: BrainEngine, oauthProvider: GBrainOAuthProvider,
  publicUrl: string | undefined, oauthTokenRateLimit: { windowMs: number; max: number }) {
  const substrateBaseUrl = resolveSubstrateBaseUrl();
  if (!substrateBaseUrl) return;
  const sql = sqlQueryForEngine(engine);
  const provisionRegistry = new ProvisionRegistry({ sql });
  const general = configuredGeneralSource();
  const provisionHost = process.env.GBRAIN_GITOLITE_HOST || 'git@localhost';
  const provisionAdminKey = process.env.GBRAIN_GITOLITE_ADMIN_SSH_KEY
    || pathJoin(homedir(), '.ssh', 'gbrain-admin');

  const operations = provisionOperations(engine, oauthProvider, provisionRegistry);
  operations.clientOps.bindMember = (slug, client) => bindCatalogMember(sql, slug, client);
  // HTTP enrollment owns the complete read grant at registry finalization, including re-enrollment.
  delete operations.clientOps.rescope;
  operations.registryOps.recordDevice = (slug, device, info) => engine.transaction(tx =>
    recordCatalogDevice(sqlQueryForEngine(tx), general, slug, device, info));
  const lookupIdentity = configuredIdentity();
  registerProvisionRoute(app, {
    substrateBaseUrl,
    substrateTLS: resolveSubstrateTLS(substrateBaseUrl),
    registry: provisionRegistry,
    lookupIdentity,
    syncIdentity: (user, cowork, username, device) => engine.transaction(tx =>
      syncCatalogIdentity(sqlQueryForEngine(tx), user, cowork, username, device)),
    browseGeneral: general ? generalCatalog(engine, general) : undefined,
    ...operations,
    ...publicGitEndpoint(provisionHost),
    adminUrl: process.env.GBRAIN_GITOLITE_ADMIN_URL || `${provisionHost}:gitolite-admin`,
    workDir: process.env.GBRAIN_GITOLITE_ADMIN_DIR || pathJoin(homedir(), '.gbrain', 'gitolite-admin'),
    gbrainUrl: process.env.GBRAIN_PUBLIC_URL || publicUrl || undefined,
    hostKeyPath: process.env.GBRAIN_SERVER_HOST_KEY || '/etc/ssh/ssh_host_ed25519_key.pub',
    gitEnv: { GIT_SSH_COMMAND: `ssh -i "${provisionAdminKey}" -o BatchMode=yes` },
    rateLimit: oauthTokenRateLimit,
  });
  return netliveCatalogMcpResult(engine, general);
}
