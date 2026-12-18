import type { Express, Request, Response as ExpressResponse } from 'express';
import { authorizeSubstrateCowork, authorizeSubstrateUser, type CoworkAuthorization, type SubstrateTLS } from './substrate-authorization.ts';
import type { GeneralRequest } from './general-catalog.ts';
import { IdentityConflict, type SyncDevice } from './catalog-access.ts';
import type { LookupIdentity } from './substrate-identity.ts';
import express from 'express';
import { catalogGrants, type CatalogSources } from './catalog-sources.ts';
import rateLimit from 'express-rate-limit';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mountCoworkEnrollment } from './cowork-enrollment.ts';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runProvisionCore,
  PUBKEY_RE,
  DEVICE_ID_RE,
  type ProvisionClientOps,
  type ProvisionSourceOps,
  type ProvisionRegistryOps,
} from './provision.ts';

/** device_name is an optional display label (provision_devices.device_name,
 *  unbounded TEXT) — truncate rather than reject so a long name never turns
 *  an otherwise-valid open-provision request into a 400. */
const DEVICE_NAME_MAX_LEN = 64;

// ── body validation ─────────────────────────────────────────────────────────

export interface ValidatedProvisionBody {
  pubkey: string;
  deviceId: string;
  deviceName?: string;
}

export type ProvisionBodyValidation =
  | { ok: true; value: ValidatedProvisionBody }
  | { ok: false; error: string };

/** Body校验:400 早退(而不是让 runProvisionCore 的内部校验抛成 500)。 */
export function validateProvisionBody(raw: unknown): ProvisionBodyValidation {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, error: 'request body must be a JSON object' };
  }
  const body = raw as Record<string, unknown>;

  const pubkey = typeof body.pubkey === 'string' ? body.pubkey.trim() : '';
  if (!pubkey || pubkey.includes('\n') || !PUBKEY_RE.test(pubkey)) {
    return { ok: false, error: 'pubkey must be a single-line OpenSSH public key' };
  }

  const deviceId = typeof body.device_id === 'string' ? body.device_id : '';
  if (!DEVICE_ID_RE.test(deviceId)) {
    return { ok: false, error: 'device_id must match ^[a-z0-9][a-z0-9-]{0,31}$' };
  }

  let deviceName: string | undefined;
  if (body.device_name !== undefined && body.device_name !== null) {
    if (typeof body.device_name !== 'string') {
      return { ok: false, error: 'device_name must be a string' };
    }
    const trimmed = body.device_name.trim();
    deviceName = trimmed.length > 0 ? trimmed.slice(0, DEVICE_NAME_MAX_LEN) : undefined;
  }

  return { ok: true, value: { pubkey, deviceId, deviceName } };
}

// ── route wiring ─────────────────────────────────────────────────────────────

export interface ProvisionRouteDeps {
  /** Undefined/empty → route is not mounted at all (spec §2: 404). */
  substrateBaseUrl?: string;
  substrateTLS?: SubstrateTLS;
  fetchImpl?: typeof fetch;
  authorizationTimeoutMs?: number;
  registry: {
    indexedWorkspace(userId: string, coworkId: string, wsid: string): Promise<string | null>;
  };
  lookupIdentity: LookupIdentity;
  syncIdentity(user: string, cowork: string, username: string, device?: SyncDevice): Promise<string>;
  catalogs?: CatalogSources;
  browseGeneral?: (request: GeneralRequest) => Promise<unknown>;
  catalogAccess?: (userId: string, coworkId: string, deviceId: string, fingerprint: string)
    => Promise<{ slug: string; clientId: string; team: string | null; general?: string } | null>;
  clientOps: ProvisionClientOps;
  sourceOps: ProvisionSourceOps;
  registryOps: ProvisionRegistryOps;
  hostLabel: string;
  gitPort: number;
  adminUrl: string;
  workDir: string;
  gbrainUrl?: string;
  hostKeyPath?: string;
  gitEnv?: Record<string, string>;
  rateLimit?: { windowMs: number; max: number };
}

/**
 * Response body: the terminal config fields (spec §2 + cowork M4
 * final-fix-wave C2's `mcp_url` addition). `secret 永不入日志` — the handler
 * never console.error()s this object or any string containing
 * `client_secret`.
 */
export interface ProvisionResponseBody {
  slug: string;
  git_host: string;
  git_port: number;
  gbrain_url: string | null;
  /** cowork M4 final-fix-wave C2 — the actual MCP endpoint (`<origin>/mcp`);
   *  see `ProvisionReport['config']['mcp_url']`'s doc comment in
   *  provision.ts for why this is a separate field from `gbrain_url`. */
  mcp_url: string | null;
  client_id: string;
  client_secret: string | null;
  server_host_key: string | null;
}

function deny(res: ExpressResponse, result: Exclude<CoworkAuthorization, { status: 200 }>) {
  const errors = { 400: 'invalid_cowork', 401: 'unauthorized', 403: 'cowork_access_denied', 503: 'substrate_unavailable' };
  res.status(result.status).json({ error: errors[result.status] });
}

async function handleProvisionRequest(req: Request, res: ExpressResponse, deps: ProvisionRouteDeps, base: string): Promise<void> {
  const auth = await authorizeSubstrateCowork(base, req.headers.authorization, req.body?.cowork_id,
    { expectedUser: req.body?.user_id ?? '', tls: deps.substrateTLS, fetchImpl: deps.fetchImpl, timeoutMs: deps.authorizationTimeoutMs });
  if (auth.status !== 200) { deny(res, auth); return; }
  const { userId, coworkId } = auth;

  if (req.body?.mode === 'catalog_sync') {
    const input = validateProvisionBody({ device_id: req.body.device_id, pubkey: req.body.device_pubkey });
    if (!input.ok || req.body.pubkey !== undefined) { res.sendStatus(400); return; }
    const fingerprint = createHash('sha256').update(input.value.pubkey).digest('hex');
    const route = await deps.catalogAccess?.(userId, coworkId, input.value.deviceId, fingerprint);
    if (!route) { res.status(403).json({ error: 'catalog_grant_unavailable' }); return; }
    res.json({ user_id: userId, cowork_id: coworkId, client_id: route.clientId,
      capability_catalog: { personal_source_id: 'cap-' + route.slug,
        ...(route.team ? { team_source_id: route.team } : {}),
        ...(route.general ? { version: 2, cowork_source_id: route.team, general_source_id: route.general } : {}) } });
    return;
  }
  const sync = req.body?.mode === 'identity_sync';
  if ((!sync && req.body?.mode !== undefined) || (sync && req.body.pubkey !== undefined)) {
    res.sendStatus(400); return;
  }
  const validation = validateProvisionBody(sync
    ? { device_id: req.body.device_id, pubkey: req.body.device_pubkey } : req.body);
  if (!validation.ok) {
    res.status(400).json({ error: 'invalid_request', error_description: validation.error });
    return;
  }
  const { pubkey, deviceId, deviceName } = validation.value;
  const identity = await deps.lookupIdentity(req.headers.authorization!.slice(7), userId, coworkId);
  if (identity.status !== 200) { deny(res, identity); return; }
  let slug: string;
  try {
    slug = await deps.syncIdentity(userId, coworkId, identity.username, sync
      ? { id: deviceId, fingerprint: createHash('sha256').update(pubkey).digest('hex') } : undefined);
  } catch (error) {
    if (!(error instanceof IdentityConflict)) throw error;
    res.status(409).json({ error: 'identity_conflict' });
    return;
  }
  if (sync) {
    res.json({ user_id: userId, cowork_id: coworkId });
    return;
  }

  // runProvisionCore reads the pubkey from a file path (shared shape with the
  // `gbrain provision` CLI, which takes --pubkey <file>). The HTTP body carries
  // the key content directly, so stage it to a throwaway temp file for the
  // duration of this one request.
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-provision-api-'));
  const pubkeyPath = join(tmpDir, 'key.pub');
  try {
    writeFileSync(pubkeyPath, pubkey + '\n');

    const report = await runProvisionCore(
      {
        userSlug: slug,
        teamSources: deps.catalogs ? catalogGrants(deps.catalogs, coworkId) : undefined,
        pubkeyPath,
        deviceId,
        deviceName,
        adminUrl: deps.adminUrl,
        workDir: deps.workDir,
        hostLabel: deps.hostLabel,
        gitPort: deps.gitPort,
        gbrainUrl: deps.gbrainUrl,
        hostKeyPath: deps.hostKeyPath,
        gitEnv: deps.gitEnv,
      },
      deps.clientOps,
      deps.sourceOps,
      deps.registryOps,
    );

    const body: ProvisionResponseBody = {
      slug: report.config.user_slug,
      git_host: report.config.host,
      git_port: report.config.git_port,
      gbrain_url: report.config.gbrain_url,
      mcp_url: report.config.mcp_url,
      client_id: report.config.client_id,
      client_secret: report.config.client_secret,
      server_host_key: report.config.server_host_key,
    };
    res.status(200).json({ ...body, user_id: userId, cowork_id: coworkId });
  } catch {
    console.error(JSON.stringify({ event: 'provision_failed', status: 500 }));
    res.status(500).json({ error: 'server_error', error_description: 'provisioning failed' });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Mount `POST /api/provision` on `app`, gated on `deps.substrateBaseUrl` being
 * set. When unset, this is a no-op — the route simply does not exist, so
 * Express's default handler answers with its ordinary 404 (spec §2: "部署未
 * 开启开通面=不存在", not a synthesized 404 body).
 *
 * Rate limiting mirrors the existing `/token` client_credentials limiter's
 * shape (same express-rate-limit config surface) — see
 * `resolveOAuthTokenRateLimit` in serve-http.ts, whose resolved config the
 * caller passes through as `deps.rateLimit`. A separate limiter instance
 * (its own counter bucket) so a burst of provisioning calls can't starve
 * token minting or vice versa.
 */
export function registerProvisionRoute(app: Express, deps: ProvisionRouteDeps): void {
  const base = deps.substrateBaseUrl;
  if (!base) return;

  // Opt in via the appliance's existing read-only bootstrap volume.
  if (existsSync('/bootstrap/cowork-ssh.enabled')) mountCoworkEnrollment(app, deps);

  const limiter = rateLimit({
    windowMs: deps.rateLimit?.windowMs ?? 15 * 60 * 1000,
    max: deps.rateLimit?.max ?? 50,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too_many_requests', error_description: 'Rate limit exceeded. Try again later.' },
  });

  const logRequest = (req: Request, res: ExpressResponse, next: express.NextFunction) => {
    const start = performance.now();
    res.once('finish', () => console.info(JSON.stringify({
      event: 'provision_http', operation: req.method === 'POST' ? 'provision' : 'workspace_status',
      status: res.statusCode, duration_ms: Math.round(performance.now() - start),
    })));
    next();
  };
  if (deps.browseGeneral) {
    app.get('/api/catalog/general', limiter, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { slug, q, offset = '0' } = req.query;
      if (Object.keys(req.query).some(k => !['q', 'slug', 'offset'].includes(k))
          || (slug !== undefined && (typeof slug !== 'string' || q !== undefined
            || !/^capabilities\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(slug) || slug.length > 1024))
          || (q !== undefined && (typeof q !== 'string' || !q.trim() || q.length > 512))
          || typeof offset !== 'string' || !/^\d{1,5}$/.test(offset)) {
        res.sendStatus(400); return;
      }
      const auth = await authorizeSubstrateUser(base, req.headers.authorization,
        { tls: deps.substrateTLS, fetchImpl: deps.fetchImpl, timeoutMs: deps.authorizationTimeoutMs });
      if (auth.status !== 200) { deny(res, auth); return; }
      try {
        const result = await deps.browseGeneral!({ slug, q, offset: Number(offset) });
        if (result == null) { res.sendStatus(404); return; }
        res.json(result);
      } catch (error) {
        res.sendStatus((error as { code?: string })?.code === 'page_not_found' ? 404 : 503);
      }
    });
  }
  app.get('/api/provision/workspace-status', logRequest, async (req, res) => {
    const { cowork_id, wsid } = req.query;
    if (typeof wsid !== 'string' || !/^[a-z0-9][a-z0-9-]{0,21}$/.test(wsid)) {
      res.sendStatus(400); return;
    }
    const auth = await authorizeSubstrateCowork(base, req.headers.authorization, cowork_id,
      { tls: deps.substrateTLS, fetchImpl: deps.fetchImpl, timeoutMs: deps.authorizationTimeoutMs });
    if (auth.status !== 200) { deny(res, auth); return; }
    const indexed = await deps.registry.indexedWorkspace(auth.userId, auth.coworkId, wsid);
    res.json({ user_id: auth.userId, cowork_id: auth.coworkId, indexed_commit: indexed,
      git_host: deps.hostLabel, git_port: deps.gitPort });
  });
  // HTTP requests share the gitolite-admin checkout. Serialize its mutations in this serving process.
  let pending: Promise<void> = Promise.resolve();
  app.post('/api/provision', logRequest, limiter, express.json(), (req, res) => {
    pending = pending.then(() => handleProvisionRequest(req, res, deps, base)).catch(() => {
      if (!res.headersSent) res.sendStatus(500);
    });
  });
}
