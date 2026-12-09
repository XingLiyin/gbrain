// cowork M4 Task 2: `POST /api/provision` — netcowork 内省自动开通(spec §2).
//
// registerProvisionRoute() is a standalone Express-route wirer (deps injected,
// same stub shape as test/provision.test.ts's ProvisionClientOps/
// ProvisionSourceOps/ProvisionRegistryOps) so this test spins a bare `express()`
// app + real HTTP listener WITHOUT bringing up runServeHttp/a real database —
// mirrors provision.test.ts's no-DB stub approach for the provision core, and
// test/admin-agents-spend.test.ts's "extract the pure/testable seam" convention
// noted in test/sources-webhook.test.ts (full runServeHttp is hard to invoke
// in-process; DB-backed E2E is a separate, DATABASE_URL-gated wave).
//
// Fake netcowork introspection server: Bun.serve() returning a fixed
// /api/auth/me response (per brief). gitolite-admin: the same local bare-repo
// fixture helper as test/provision.test.ts (git clone supports plain paths,
// zero SSH).
import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerProvisionRoute,
  resolveNetcoworkBaseUrl,
  introspectNetcoworkUser,
  validateProvisionBody,
  type ProvisionRouteDeps,
} from '../src/commands/provision-endpoint.ts';
import type {
  ProvisionClientOps,
  ProvisionSourceOps,
  ProvisionRegistryOps,
} from '../src/commands/provision.ts';

// ── shared fixtures (mirrors test/provision.test.ts) ───────────────────────

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const servers: Array<{ stop(force?: boolean): unknown; port: number | undefined }> = [];
const httpServers: Array<{ close(cb?: (err?: Error) => void): unknown }> = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.stop(true);
  for (const s of httpServers.splice(0)) { try { s.close(); } catch { /* already closed */ } }
});

function bareAdminRepo(root: string): string {
  const bare = join(root, 'gitolite-admin.git');
  const seed = join(root, 'seed');
  spawnSync('git', ['init', '--bare', bare], { encoding: 'utf-8' });
  spawnSync('git', ['init', seed], { encoding: 'utf-8' });
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: seed, encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(join(seed, 'conf'), '');
  spawnSync('git', ['-C', seed, 'add', '.'], { encoding: 'utf-8' });
  git('commit', '-m', 'seed', '--allow-empty');
  git('remote', 'add', 'origin', bare);
  git('push', 'origin', 'HEAD:master');
  return bare;
}

function adminLsTree(bare: string): string[] {
  const r = spawnSync('git', ['-C', bare, 'ls-tree', '-r', 'HEAD', '--name-only'],
    { encoding: 'utf-8' });
  return (r.stdout ?? '').trim().split('\n').filter(Boolean);
}

const PUBKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake alice@dev';

/** Fake netcowork: serves a fixed /api/auth/me. Returns {url, close}. */
type FakeNetcoworkResponse = { status: number; body?: unknown; delayMs?: number };
function fakeNetcowork(opts: {
  respond?: (token: string | null) => FakeNetcoworkResponse;
} = {}): string {
  const respond: (token: string | null) => FakeNetcoworkResponse = opts.respond ?? ((token) => {
    if (token === 'good-jwt') return { status: 200, body: { id: 'nc-alice-1', username: 'Alice Example' } };
    return { status: 401, body: { error: 'invalid_token' } };
  });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== '/api/auth/me') return new Response('not found', { status: 404 });
      const auth = req.headers.get('authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : null;
      const { status, body, delayMs } = respond(token);
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      return new Response(body !== undefined ? JSON.stringify(body) : undefined, {
        status,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

interface RecordedDevice {
  slug: string;
  deviceId: string;
  clientId: string;
  pubkeyFp: string;
  deviceName?: string;
}

function stubOps() {
  const registered: Array<{ name: string; sourceId: string; federatedRead: string[] }> = [];
  const rescoped: Array<{ clientId: string; federatedRead: string[] }> = [];
  const rotated: Array<{ clientId: string }> = [];
  const devices: RecordedDevice[] = [];
  let nextClientId = 0;
  let nextSecret = 0;
  const slugs = new Map<string, string>(); // netcoworkUserId -> slug

  const clientOps: ProvisionClientOps = {
    register: async (name, sourceId, federatedRead) => {
      registered.push({ name, sourceId, federatedRead });
      nextClientId++;
      return { clientId: `client-${nextClientId}`, clientSecret: `secret-initial-${nextClientId}` };
    },
    rescope: async (clientId, federatedRead) => { rescoped.push({ clientId, federatedRead }); },
    rotate: async (clientId) => {
      rotated.push({ clientId });
      nextSecret++;
      return { clientSecret: `secret-rotated-${nextSecret}` };
    },
  };
  const sourceOps: ProvisionSourceOps = {
    listWsSources: async () => [],
    ensureCapSource: async () => {},
  };
  const registryOps: ProvisionRegistryOps = {
    getDevice: async (slug, deviceId) => {
      const rec = devices.find(d => d.slug === slug && d.deviceId === deviceId);
      return rec ? { clientId: rec.clientId } : null;
    },
    recordDevice: async (slug, deviceId, info) => {
      const idx = devices.findIndex(d => d.slug === slug && d.deviceId === deviceId);
      const row: RecordedDevice = { slug, deviceId, ...info };
      if (idx >= 0) devices[idx] = row; else devices.push(row);
    },
  };
  const registry = {
    resolveSlug: async (netcoworkUserId: string, username: string) => {
      const existing = slugs.get(netcoworkUserId);
      if (existing) return existing;
      const base = username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || 'user';
      slugs.set(netcoworkUserId, base);
      return base;
    },
  };
  return { clientOps, sourceOps, registryOps, registry, registered, rescoped, rotated, devices };
}

function buildApp(root: string, deps: Partial<ProvisionRouteDeps> & { bare: string }) {
  const app = express();
  const st = stubOps();
  const fullDeps: ProvisionRouteDeps = {
    netcoworkBaseUrl: deps.netcoworkBaseUrl,
    coworkAuthorityUrl: deps.coworkAuthorityUrl,
    fetchImpl: deps.fetchImpl,
    introspectTimeoutMs: deps.introspectTimeoutMs ?? 500,
    registry: deps.registry ?? st.registry,
    clientOps: deps.clientOps ?? st.clientOps,
    sourceOps: deps.sourceOps ?? st.sourceOps,
    registryOps: deps.registryOps ?? st.registryOps,
    hostLabel: deps.hostLabel ?? 'git@team-server',
    gitPort: deps.gitPort ?? 2222,
    adminUrl: deps.adminUrl ?? deps.bare,
    workDir: deps.workDir ?? join(root, 'admin-work'),
    gbrainUrl: deps.gbrainUrl,
    hostKeyPath: deps.hostKeyPath,
    gitEnv: deps.gitEnv,
    rateLimit: deps.rateLimit,
  };
  registerProvisionRoute(app, fullDeps);
  return { app, st };
}

async function listen(app: express.Express): Promise<string> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
    httpServers.push(server);
  });
}

// ── unit tests for pure helpers ─────────────────────────────────────────────

describe('resolveNetcoworkBaseUrl', () => {
  test('unset/empty → undefined', () => {
    expect(resolveNetcoworkBaseUrl({})).toBeUndefined();
    expect(resolveNetcoworkBaseUrl({ GBRAIN_NETCOWORK_BASE_URL: '' })).toBeUndefined();
    expect(resolveNetcoworkBaseUrl({ GBRAIN_NETCOWORK_BASE_URL: '   ' })).toBeUndefined();
  });

  test('trims whitespace and trailing slash', () => {
    expect(resolveNetcoworkBaseUrl({ GBRAIN_NETCOWORK_BASE_URL: ' https://nc.example.com/ ' }))
      .toBe('https://nc.example.com');
  });
});

describe('validateProvisionBody', () => {
  test('accepts a valid body with optional device_name', () => {
    const r = validateProvisionBody({ pubkey: PUBKEY, device_id: 'laptop', device_name: 'Alice Laptop' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ pubkey: PUBKEY, deviceId: 'laptop', deviceName: 'Alice Laptop' });
  });

  test('accepts a valid body without device_name', () => {
    const r = validateProvisionBody({ pubkey: PUBKEY, device_id: 'phone' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.deviceName).toBeUndefined();
  });

  test('rejects bad pubkey', () => {
    expect(validateProvisionBody({ pubkey: 'not a key', device_id: 'laptop' }).ok).toBe(false);
    expect(validateProvisionBody({ device_id: 'laptop' }).ok).toBe(false);
  });

  test('rejects bad device_id', () => {
    for (const device_id of ['', 'My Laptop', 'a@b', 'UPPER', 'x'.repeat(33)]) {
      expect(validateProvisionBody({ pubkey: PUBKEY, device_id }).ok).toBe(false);
    }
  });

  test('truncates an overlong device_name rather than rejecting', () => {
    const long = 'x'.repeat(200);
    const r = validateProvisionBody({ pubkey: PUBKEY, device_id: 'laptop', device_name: long });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.deviceName!.length).toBeLessThan(200);
  });

  test('rejects non-object body', () => {
    expect(validateProvisionBody(null).ok).toBe(false);
    expect(validateProvisionBody('nope').ok).toBe(false);
  });
});

describe('introspectNetcoworkUser', () => {
  test('200 with valid user body resolves {id, username}', async () => {
    const base = fakeNetcowork();
    const user = await introspectNetcoworkUser(base, 'good-jwt');
    expect(user).toEqual({ id: 'nc-alice-1', username: 'Alice Example' });
  });

  test('non-200 → null', async () => {
    const base = fakeNetcowork();
    const user = await introspectNetcoworkUser(base, 'bad-jwt');
    expect(user).toBeNull();
  });

  test('network error (nothing listening) → null', async () => {
    const user = await introspectNetcoworkUser('http://127.0.0.1:1', 'good-jwt');
    expect(user).toBeNull();
  });

  test('timeout → null', async () => {
    const base = fakeNetcowork({ respond: () => ({ status: 200, body: { id: '1', username: 'a' }, delayMs: 200 }) });
    const user = await introspectNetcoworkUser(base, 'good-jwt', fetch, 20);
    expect(user).toBeNull();
  });
});

// ── HTTP-level tests: registerProvisionRoute() on a bare express() app ─────

describe('POST /api/provision', () => {
  test('success: first-time provision returns device settings and lands the pubkey', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeNetcowork();
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer good-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['client_id', 'client_secret', 'gbrain_url', 'git_host', 'git_port', 'mcp_url', 'server_host_key', 'slug'].sort(),
    );
    expect(typeof body.slug).toBe('string');
    expect(body.slug).toBe('alicee'); // normalizeBase('Alice Example', 6) — see provision-registry.ts
    expect(body.git_host).toBe('git@team-server');
    expect(body.git_port).toBe(2222);
    expect(body.client_id).toBe('client-1');
    expect(body.client_secret).toBe('secret-initial-1');
    // No gbrainUrl configured in this fixture -> both URL fields null (cowork
    // M4 final-fix-wave C2: mcp_url mirrors gbrain_url's "unset" case).
    expect(body.gbrain_url).toBeNull();
    expect(body.mcp_url).toBeNull();
    expect(adminLsTree(bare).some(p => p.startsWith(`keydir/${body.slug}@laptop.pub`))).toBe(true);
  });

  test('re-provisioning the same (user, device) rotates the client secret, client_id stable', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeNetcowork();
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: nc });
    const base = await listen(app);

    const call = () => fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer good-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: PUBKEY, device_id: 'laptop' }),
    });
    const r1 = await (await call()).json() as any;
    const r2 = await (await call()).json() as any;
    expect(r2.client_id).toBe(r1.client_id);
    expect(r2.client_secret).not.toBe(r1.client_secret);
  });

  test('invalid/expired JWT → 401 {error: "unauthorized"}, no provisioning side effects', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeNetcowork();
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer totally-bogus', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    // No provisioning side effect: only the seed fixture's `conf` file, no keydir/ entry.
    expect(adminLsTree(bare).some(p => p.startsWith('keydir/'))).toBe(false);
  });

  test('missing Authorization header → 401', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeNetcowork();
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  test('introspection unreachable (network error) → 401, not 500', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: 'http://127.0.0.1:1' });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer good-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  test('bad body → 400, before any introspection side effect matters', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeNetcowork();
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer good-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: 'not a key', device_id: 'laptop' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe('invalid_request');
  });

  test('GBRAIN_NETCOWORK_BASE_URL not configured → route not mounted → 404', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: undefined });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(404);
  });

  test('client_secret never appears in a non-200 response body', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeNetcowork();
    const { app } = buildApp(root, { bare, netcoworkBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bad-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: PUBKEY, device_id: 'laptop' }),
    });
    const text = await res.text();
    expect(text).not.toContain('secret');
  });
});

test('scoped provision requires the verified user and Cowork from the authority', async () => {
  const root = tempDir('gbrain-provep-');
  const bare = bareAdminRepo(root);
  const calls: string[][] = [];
  const {app} = buildApp(root, {bare, coworkAuthorityUrl: 'https://authority.example', netcoworkBaseUrl: 'https://other.example',
    gitPort: 2222, hostLabel: 'git@brain.example.org',
    fetchImpl: (async (url, init) => {
      expect(init?.headers).toEqual({Authorization: 'Bearer scoped'});
      return new Response(JSON.stringify({user_id: 'u1', cowork_id: 'a'}), {status: 200});
    }) as typeof fetch,
    registry: {resolveSlug: async () => { throw new Error('legacy lookup'); },
      indexedWorkspace: async () => null,
      resolveCoworkSlug: async (u, c) => { calls.push([u, c]); return 'scope1'; }}});
  const base = await listen(app);
  const send = (user_id?: string, cowork_id?: string) => fetch(base + '/api/provision', {
    method: 'POST', headers: {Authorization: 'Bearer scoped', 'Content-Type': 'application/json'},
    body: JSON.stringify({pubkey: PUBKEY, device_id: 'pc1', user_id, cowork_id})});
  expect((await send('u1')).status).toBe(400);
  expect((await send(undefined, 'a')).status).toBe(403);
  expect((await send('u2', 'a')).status).toBe(403);
  expect((await send('u1', 'b')).status).toBe(403);
  const opened = await send('u1', 'a');
  expect(opened.status).toBe(200);
  const endpoint = {git_host: 'git@brain.example.org', git_port: 2222};
  expect(await opened.json()).toMatchObject(endpoint);
  const status = await fetch(base + '/api/provision/workspace-status?cowork_id=a&wsid=docs', {
    headers: {Authorization: 'Bearer scoped'},
  });
  expect(status.status).toBe(200);
  expect(await status.json()).toEqual({user_id: 'u1', cowork_id: 'a', indexed_commit: null, ...endpoint});
  expect(calls).toEqual([['u1', 'a']]);
});
