import { homedir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { registerProvisionRoute, resolveNetcoworkBaseUrl } from './provision-endpoint.ts';
import { ProvisionRegistry } from '../core/provision-registry.ts';
import { provisionOperations, publicGitEndpoint } from './provision.ts';
import type { Express } from 'express';
import type { BrainEngine } from '../core/engine.ts';
import type { GBrainOAuthProvider } from '../core/oauth-provider.ts';
import { sqlQueryForEngine, type SqlQuery } from '../core/sql-query.ts';

export function coworkDeviceActivity(sql: SqlQuery) {
  if (!process.env.GBRAIN_COWORK_AUTHORITY_URL && !resolveNetcoworkBaseUrl(process.env)) return undefined;
  const registry = new ProvisionRegistry({ sql });
  return (id: string) => registry.recordClientActivity(id);
}

export function mountCoworkProvision(app: Express, engine: BrainEngine, oauthProvider: GBrainOAuthProvider,
  publicUrl: string | undefined, oauthTokenRateLimit: { windowMs: number; max: number }): void {
  if (!process.env.GBRAIN_COWORK_AUTHORITY_URL && !resolveNetcoworkBaseUrl(process.env)) return;
  const sql = sqlQueryForEngine(engine);
  const netcoworkBaseUrl = resolveNetcoworkBaseUrl(process.env);
  const provisionRegistry = new ProvisionRegistry({ sql });
  const provisionHost = process.env.GBRAIN_GITOLITE_HOST || 'git@localhost';
  const provisionAdminKey = process.env.GBRAIN_GITOLITE_ADMIN_SSH_KEY
    || pathJoin(homedir(), '.ssh', 'gbrain-admin');

  registerProvisionRoute(app, {
    netcoworkBaseUrl,
    coworkAuthorityUrl: process.env.GBRAIN_COWORK_AUTHORITY_URL,
    registry: provisionRegistry,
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
