/**
 * `POST /api/provision` — netcowork 内省自动开通(cowork M4a,spec §2).
 *
 * gbrain 服务端收敛的开通面:桌面端登录后拿着 netcowork 的 JWT 直接换开通
 * (无需运营者手跑 `gbrain provision` CLI)。信任根 = netcowork 登录 —— 内省
 * 拒 → 开通拒(账号被封禁的唯一正门)。
 *
 * 复用 T1 的核心(`runProvisionCore` + `ProvisionRegistry`):本模块只做
 * ①内省 netcowork 身份 ②校验 body ③把 pubkey 落一个临时文件 ④调核心。
 * `registerProvisionRoute` 独立于 `runServeHttp` 可单测(依赖全部注入,
 * express app 由调用方传入)——见 test/provision-endpoint.test.ts 顶部注释:
 * 完整 runServeHttp 难以在进程内单测(见 test/sources-webhook.test.ts),
 * 所以这里走"纯函数 + 可注入依赖的路由挂载器"这一套既有约定
 * (test/admin-agents-spend.test.ts 的 queryAgentClientSpend 同款套路)。
 */
import type { Express, Request, Response as ExpressResponse } from 'express';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

// ── env resolution ──────────────────────────────────────────────────────────

/**
 * `GBRAIN_NETCOWORK_BASE_URL` gates the whole endpoint's existence: unset →
 * the deployment hasn't opted into self-service open-provisioning, and
 * `registerProvisionRoute` simply doesn't mount the route (spec §2: "部署未
 * 开启开通面=不存在" — a bare Express 404, not a 404 body we craft).
 */
export function resolveNetcoworkBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.GBRAIN_NETCOWORK_BASE_URL;
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : undefined;
}

// ── netcowork introspection ─────────────────────────────────────────────────

export interface NetcoworkUser {
  id: string;
  username: string;
}

/**
 * `GET <baseUrl>/api/auth/me` with the caller's bearer token. Per brief:
 * non-200 OR any network/timeout error is uniformly "unauthorized" — this
 * function does NOT distinguish revoked-token / netcowork-unreachable /
 * malformed-response to the caller (that distinction has no actionable
 * difference at the open-provision boundary, and NOT distinguishing avoids
 * leaking netcowork's internal state to an unauthenticated prober).
 *
 * Response body shape: cowork's electron/lib/auth.js never actually parses
 * the /api/auth/me body (it only checks `r.status`), so there is no in-repo
 * consumer pinning the wire shape. The one place a netcowork user object DOES
 * flow through cowork (the OAuth token exchange's `data.user`, saved verbatim
 * as the desktop session) is a FLAT `{id, username, role}` object (see
 * electron/lib/auth.js's `DEV_USER` shape + `startLogin`'s `saveSession`) —
 * not wrapped under a `user` key. This function expects that flat shape, with
 * a defensive fallback to `body.user` in case a real deployment nests it —
 * costs nothing and the flat case is checked first.
 */
export async function introspectNetcoworkUser(
  baseUrl: string,
  bearerToken: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<NetcoworkUser | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
      signal: controller.signal,
    });
  } catch {
    // Network error, DNS failure, TLS failure, or AbortController timeout —
    // all collapse to "unauthorized" per brief (no network-vs-auth distinction).
    return null;
  } finally {
    clearTimeout(timer);
  }
  if (res.status !== 200) return null;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const flat = body as Record<string, unknown>;
  const nested = (typeof flat.user === 'object' && flat.user !== null) ? flat.user as Record<string, unknown> : null;
  const source = flat.id != null ? flat : (nested ?? flat);
  const id = source.id;
  const username = source.username;
  if (id == null || typeof username !== 'string' || username.length === 0) return null;
  return { id: String(id), username };
}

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
  netcoworkBaseUrl: string | undefined;
  coworkAuthorityUrl?: string;
  fetchImpl?: typeof fetch;
  introspectTimeoutMs?: number;
  registry: { resolveSlug(netcoworkUserId: string, username: string): Promise<string>;
    indexedWorkspace?(userId: string, coworkId: string, wsid: string): Promise<string | null>;
    resolveCoworkSlug?(userId: string, coworkId: string, username: string): Promise<string> };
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

async function verifyCowork(base: string, token: string, cowork: string, fetcher: typeof fetch,
                            timeout: number): Promise<NetcoworkUser | null> {
  try {
    const url = base.replace(/\/+$/, '') + '/api/v1/coworks/' + encodeURIComponent(cowork) + '/knowledge-identity';
    const response = await fetcher(url, { headers: { Authorization: 'Bearer ' + token },
      redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) return null;
    const who = await response.json();
    return who.cowork_id === cowork && typeof who.user_id === 'string' && who.user_id
      ? { id: who.user_id, username: who.user_id } : null;
  } catch { return null; }
}

async function handleProvisionRequest(req: Request, res: ExpressResponse, deps: ProvisionRouteDeps): Promise<void> {
  const authHeader = req.headers.authorization ?? '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
  if (!bearerToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const scoped = Boolean(deps.coworkAuthorityUrl);
  if (!scoped && req.body && Object.hasOwn(req.body, 'cowork_id')) {
    res.sendStatus(404);
    return;
  }
  const coworkId = req.body?.cowork_id;
  if (scoped && (typeof coworkId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(coworkId))) {
    res.status(400).json({ error: 'invalid_cowork' });
    return;
  }
  const baseUrl = scoped ? deps.coworkAuthorityUrl : deps.netcoworkBaseUrl;
  if (!baseUrl) {
    res.status(404).end();
    return;
  }
  const fetcher = deps.fetchImpl ?? fetch;
  const timeout = deps.introspectTimeoutMs ?? 5000;
  const user = scoped
    ? await verifyCowork(baseUrl, bearerToken, coworkId, fetcher, timeout)
    : await introspectNetcoworkUser(baseUrl, bearerToken, fetcher, timeout);
  if (scoped && (!user || req.body.user_id !== user.id || !deps.registry.resolveCoworkSlug)) {
    res.status(403).json({ error: 'cowork_access_denied' });
    return;
  }
  if (!user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const validation = validateProvisionBody(req.body);
  if (!validation.ok) {
    res.status(400).json({ error: 'invalid_request', error_description: validation.error });
    return;
  }
  const { pubkey, deviceId, deviceName } = validation.value;

  // runProvisionCore reads the pubkey from a file path (shared shape with the
  // `gbrain provision` CLI, which takes --pubkey <file>). The HTTP body carries
  // the key content directly, so stage it to a throwaway temp file for the
  // duration of this one request.
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-provision-api-'));
  const pubkeyPath = join(tmpDir, 'key.pub');
  try {
    writeFileSync(pubkeyPath, pubkey + '\n');

    const slug = scoped
      ? await deps.registry.resolveCoworkSlug!(user.id, coworkId, user.username)
      : await deps.registry.resolveSlug(user.id, user.username);

    const report = await runProvisionCore(
      {
        userSlug: slug,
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
    res.status(200).json(scoped ? { ...body, user_id: user.id, cowork_id: coworkId } : body);
  } catch (e) {
    // secret 永不入日志: log only the error message/type, never the request
    // body or the response payload (which may carry a freshly rotated secret).
    const msg = e instanceof Error ? e.message : 'Unknown error';
    console.error('[provision-endpoint] provisioning failed:', msg);
    res.status(500).json({ error: 'server_error', error_description: 'provisioning failed' });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Mount `POST /api/provision` on `app`, gated on `deps.netcoworkBaseUrl` being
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
  if (!deps.netcoworkBaseUrl && !deps.coworkAuthorityUrl) return;

  const limiter = rateLimit({
    windowMs: deps.rateLimit?.windowMs ?? 15 * 60 * 1000,
    max: deps.rateLimit?.max ?? 50,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too_many_requests', error_description: 'Rate limit exceeded. Try again later.' },
  });

  if (deps.coworkAuthorityUrl && deps.registry.indexedWorkspace) {
    const authority = deps.coworkAuthorityUrl;
    app.get('/api/provision/workspace-status', async (req, res) => {
      const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
      const { cowork_id, wsid } = req.query;
      if (!token || typeof cowork_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(cowork_id)
          || typeof wsid !== 'string' || !/^[a-z0-9][a-z0-9-]{0,21}$/.test(wsid)) {
        res.sendStatus(400); return;
      }
      const who = await verifyCowork(authority, token, cowork_id, deps.fetchImpl ?? fetch,
                                     deps.introspectTimeoutMs ?? 5000);
      if (!who) { res.sendStatus(403); return; }
      const indexed = await deps.registry.indexedWorkspace!(who.id, cowork_id, wsid);
      res.json({ user_id: who.id, cowork_id, indexed_commit: indexed,
        git_host: deps.hostLabel, git_port: deps.gitPort });
    });
  }
  // HTTP requests share the gitolite-admin checkout. Serialize its mutations in this serving process.
  let pending: Promise<void> = Promise.resolve();
  app.post('/api/provision', limiter, express.json(), (req, res) => {
    pending = pending.then(() => handleProvisionRequest(req, res, deps)).catch(() => {
      if (!res.headersSent) res.sendStatus(500);
    });
  });
}
