import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerProvisionRoute,
  validateProvisionBody,
  type ProvisionRouteDeps,
} from '../src/commands/provision-endpoint.ts';
import { authorizeSubstrateCowork, resolveSubstrateBaseUrl } from '../src/commands/substrate-authorization.ts';
import { createHash, createHmac } from 'node:crypto';
import { substrateIdentity } from '../src/commands/substrate-identity.ts';
import { IdentityConflict } from '../src/commands/catalog-access.ts';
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

// Accept only the identical pre-issued test token; the production issuer is Substrate.
function testToken(subject = 'alice', expires = Math.floor(Date.now() / 1000) + 600) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const parts = [encode({ alg: 'HS256' }), encode({ surrogate_id: subject, exp: expires })].join('.');
  return parts + '.' + createHmac('sha256', 'fixture').update(parts).digest('base64url');
}
const GOOD = testToken();
const BEARER = 'Bearer ' + GOOD;
const scope = { user_id: 'alice', cowork_id: 'mobile' };

function fakeSubstrate(grants = [{ agentId: scope.cowork_id, version: 1 }], calls: string[] = []): string {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      if (path === '/api/platform/oauth/token') {
        return Response.json({ access_token: 'fixture-service-token', expires_in: 600 });
      }
      if (path === '/api/internal/auth/introspect') {
        if (req.headers.get('Authorization') !== 'Bearer fixture-service-token') return new Response(null, { status: 401 });
        const body = await req.json() as { userToken?: string };
        if (body.userToken !== GOOD) return Response.json({ active: false });
        return Response.json({ active: true, user: { subject: 'alice', username: '001234' },
          domains: [{ coworkId: scope.cowork_id, member: true }] });
      }
      if (path === '/api/me/agents') {
        if (req.headers.get('Authorization') !== BEARER) return new Response(null, { status: 401 });
        return Response.json(grants);
      }
      return new Response(null, { status: 404 });
    },
  });
  servers.push(server);
  return 'http://127.0.0.1:' + server.port;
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
    indexedWorkspace: async () => null,
  };
  return { clientOps, sourceOps, registryOps, registry, registered, rescoped, rotated, devices };
}

function buildApp(root: string, deps: Partial<ProvisionRouteDeps> & { bare: string }) {
  const app = express();
  const st = stubOps();
  const fullDeps: ProvisionRouteDeps = {
    substrateBaseUrl: deps.substrateBaseUrl,
    fetchImpl: deps.fetchImpl,
    authorizationTimeoutMs: deps.authorizationTimeoutMs ?? 500,
    registry: deps.registry ?? st.registry,
    lookupIdentity: deps.lookupIdentity ?? substrateIdentity(deps.substrateBaseUrl ?? 'http://127.0.0.1:1', 'brain', 'fixture'),
    syncIdentity: deps.syncIdentity ?? (async () => 'scope1'),
    browseGeneral: deps.browseGeneral,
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

test('identity sync verifies the subject and device without rotating secrets or enrolling', async () => {
  const calls: unknown[] = [];
  const requests: string[] = [];
  const root = tempDir('gbrain-sync-');
  const { app, st } = buildApp(root, { bare: '', substrateBaseUrl: fakeSubstrate([], requests),
    syncIdentity: async (user, cowork, username, device) => {
      if (device?.id !== 'pc') throw new IdentityConflict();
      calls.push([user, cowork, username, device.fingerprint]);
      return 'scope1';
    },
  });
  const url = await listen(app);
  const sync = (device_id: string, user_id = 'alice') => fetch(url + '/api/provision', {
    method: 'POST', headers: { authorization: BEARER, 'content-type': 'application/json' },
    body: JSON.stringify({ ...scope, mode: 'identity_sync', device_id, device_pubkey: PUBKEY, user_id,
      username: 'spoofed', member_id: 'admin' }),
  });
  expect((await sync('pc', 'someone')).status).toBe(403);
  expect(calls).toHaveLength(0);
  expect(await (await sync('pc')).json()).toEqual(scope);
  expect(calls).toEqual([['alice', 'mobile', '001234', createHash('sha256').update(PUBKEY).digest('hex')]]);
  expect((await sync('retired')).status).toBe(409);
  expect(requests).toEqual(['/api/platform/oauth/token', ...Array(3).fill('/api/internal/auth/introspect')]);
  expect([...st.rotated, ...st.rescoped, ...st.registered, ...st.devices]).toEqual([]);
});

test('introspection caches service tokens only and rejects untrusted or incomplete identities', async () => {
  let issued = 0;
  const body = { active: true, user: { subject: 's1', username: '00123' },
    domains: [{ coworkId: 'dev', member: true, cloud: false }] };
  const lookup = substrateIdentity('https://internal', 'brain', 'secret', undefined,
    (async (url: string, init: RequestInit) => {
      if (url.endsWith('/oauth/token')) {
        expect(String(init.body)).toBe('grant_type=client_credentials&client_id=brain&client_secret=secret');
        return Response.json({ access_token: 'service-' + ++issued, expires_in: 600 });
      }
      expect(url).toBe('https://internal/api/internal/auth/introspect');
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer service-' + issued);
      expect(JSON.parse(String(init.body))).toEqual({ userToken: GOOD });
      return issued === 1 ? new Response(null, { status: 401 }) : Response.json(body);
    }) as typeof fetch);
  expect(await lookup(GOOD, 's1', 'dev')).toEqual({ status: 200, username: '00123' });
  body.user.username = 'New123';
  expect(await lookup(GOOD, 's1', 'dev')).toEqual({ status: 200, username: 'new123' });
  expect((await lookup(GOOD, 's2', 'dev')).status).toBe(403);
  expect((await lookup(GOOD, 's1', 'ops')).status).toBe(403);
  body.domains[0].member = false;
  expect((await lookup(GOOD, 's1', 'dev')).status).toBe(403);
  body.domains[0].cloud = true;
  expect((await lookup(GOOD, 's1', 'dev')).status).toBe(403);
  body.domains[0].member = true;
  expect((await lookup(GOOD, 's1', 'dev')).status).toBe(200);
  for (const value of ['s1', '', 'user#', 'a'.repeat(61)]) {
    body.user.username = value;
    expect((await lookup(GOOD, 's1', 'dev')).status).toBe(403);
  }
  body.active = false;
  expect((await lookup(GOOD, 's1', 'dev')).status).toBe(401);
  expect(issued).toBe(2);
});

test('introspection shares service-token issuance and respects upstream Retry-After', async () => {
  let issued = 0;
  let introspections = 0;
  const lookup = substrateIdentity('https://internal', 'brain', 'secret', undefined,
    (async (url: string) => {
      if (url.endsWith('/oauth/token')) {
        issued++;
        return Response.json({ access_token: 'service', expires_in: 600 });
      }
      introspections++;
      return introspections <= 2 ? Response.json({ active: true, user: { subject: 's1', username: '00123' },
        domains: [{ coworkId: 'dev', member: true }] }) : new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    }) as typeof fetch);
  expect(await Promise.all([lookup(GOOD, 's1', 'dev'), lookup(GOOD, 's1', 'dev'), lookup(GOOD, 's2', 'dev')])).toEqual([
    { status: 200, username: '00123' }, { status: 200, username: '00123' }, { status: 403 }]);
  expect(issued).toBe(1);
  expect(introspections).toBe(2);
  expect(await lookup(GOOD, 's1', 'dev')).toEqual({ status: 503, retryAfterMs: 120_000 });
  expect((await lookup(GOOD, 's1', 'dev')).status).toBe(503);
  expect(introspections).toBe(3);
});

test('fixed general browsing works without Cowork membership', async () => {
  const root = tempDir('general-test-');
  const { app, st } = buildApp(root, { bare: '', substrateBaseUrl: fakeSubstrate([]),
    browseGeneral: async input => input });
  const browse = await listen(app) + '/api/catalog/general';
  const headers = { authorization: BEARER, 'content-type': 'application/json' };
  expect((await fetch(browse)).status).toBe(401);
  expect((await fetch(browse + '?source_id=team-other', { headers })).status).toBe(400);
  expect((await fetch(browse + '?slug=workspaces/x', { headers })).status).toBe(400);
  expect(await (await fetch(browse + '?q=browser', { headers })).json()).toEqual({ q: 'browser', offset: 0 });
  expect(st.registered).toHaveLength(0);
});

// ── unit tests for pure helpers ─────────────────────────────────────────────

describe('resolveSubstrateBaseUrl', () => {
  test('unset/empty → undefined', () => {
    expect(resolveSubstrateBaseUrl({})).toBeUndefined();
    expect(resolveSubstrateBaseUrl({ NLC_SUBSTRATE_BASE_URL: '' })).toBeUndefined();
    expect(resolveSubstrateBaseUrl({ NLC_SUBSTRATE_BASE_URL: '   ' })).toBeUndefined();
  });

  test('trims whitespace and trailing slash', () => {
    expect(resolveSubstrateBaseUrl({ NLC_SUBSTRATE_BASE_URL: ' https://nc.example.com/prefix/api/ ' }))
      .toBe('https://nc.example.com/prefix');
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

describe('Substrate authorization', () => {
  const root = 'https://substrate.test/deployment';
  async function verify(response: Response, token = GOOD, expectedUser = 'alice') {
    const calls: Request[] = [];
    const fetchImpl = (async (input, init) => {
      calls.push(new Request(input, init));
      return response;
    }) as typeof fetch;
    const auth = await authorizeSubstrateCowork(root, 'Bearer ' + token, 'mobile', { expectedUser, fetchImpl });
    return { auth, calls };
  }

  test('a listed Cowork authenticates and authorizes in one call', async () => {
    const { auth, calls } = await verify(Response.json([{agentId: 'mobile'}]));
    expect(auth).toEqual({status: 200, userId: 'alice', coworkId: 'mobile'});
    expect(calls.map(r => r.url)).toEqual([root + '/api/me/agents']);
    expect(calls[0].headers.get('authorization')).toBe(BEARER);
    expect(calls[0].redirect).toBe('error');
  });

  test('an empty list or a different Cowork denies access after one request', async () => {
    for (const grants of [[], [{agentId: 'other'}], [{agentId: 'mobile-extra'}]]) {
      const { auth, calls } = await verify(Response.json(grants));
      expect(auth).toEqual({status: 403});
      expect(calls.map(r => r.url)).toEqual([root + '/api/me/agents']);
    }
  });

  test('invalid identities, upstream refusals and malformed grants fail after one request', async () => {
    for (const [response, token, user, status] of [
      [new Response(null, {status: 401}), GOOD, 'alice', 401],
      [new Response(null, {status: 403}), GOOD, 'alice', 403],
      [new Response(null, {status: 500}), GOOD, 'alice', 503],
      [new Response('unexpected'), GOOD, 'alice', 503],
      [Response.json([{}]), GOOD, 'alice', 503],
      [Response.json([]), testToken(''), 'alice', 401],
      [Response.json([]), testToken('alice', 1), 'alice', 401],
      [Response.json([]), GOOD, 'bob', 403],
    ] as const) {
      const result = await verify(response, token, user);
      expect(result.auth.status).toBe(status);
      expect(result.calls).toHaveLength(1);
    }
  });

  test('Substrate timeout is an availability error', async () => {
    const server = Bun.serve({ port: 0, async fetch() {
      await Bun.sleep(200);
      return Response.json([{agentId: 'mobile'}]);
    } });
    servers.push(server);
    const address = 'http://127.0.0.1:' + server.port;
    expect((await authorizeSubstrateCowork(address, BEARER, 'mobile', { timeoutMs: 20 })).status).toBe(503);
  });
});

describe('POST /api/provision', () => {
  test('HTTP enrollment stages owner sources and binds the verified member before recording the device', async () => {
    const root = tempDir('gbrain-catalog-enroll-');
    const { app, st } = buildApp(root, { bare: bareAdminRepo(root), substrateBaseUrl: fakeSubstrate() });
    const bound: string[] = [];
    st.clientOps.bindMember = async (slug, client) => { bound.push(slug + ':' + client); };
    const url = await listen(app);
    const res = await fetch(url + '/api/provision', {
      method: 'POST', headers: { authorization: BEARER, 'content-type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop', cowork_source_id: 'team-dev' }),
    });
    expect(res.status).toBe(200);
    expect(st.registered[0].federatedRead).toEqual(['cap-scope1']);
    expect(bound).toEqual(['scope1:client-1']);
  });

  test('success: first-time provision returns device settings and lands the pubkey', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeSubstrate();
    const { app } = buildApp(root, { bare, substrateBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: BEARER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['user_id', 'cowork_id', 'client_id', 'client_secret', 'gbrain_url', 'git_host', 'git_port', 'mcp_url', 'server_host_key', 'slug'].sort(),
    );
    expect(typeof body.slug).toBe('string');
    expect(body.slug).toBe('scope1');
    expect(body).toMatchObject(scope);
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

  test('opening and re-opening use only introspection, with one final grant update and stable client ID', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const requests: string[] = [];
    const nc = fakeSubstrate([], requests);
    const st = stubOps();
    delete st.clientOps.rescope;
    const finalized: string[] = [];
    const { app } = buildApp(root, { bare, substrateBaseUrl: nc, clientOps: st.clientOps,
      registryOps: { ...st.registryOps, recordDevice: async (slug, device, info) => {
        finalized.push(info.clientId);
        await st.registryOps.recordDevice(slug, device, info);
      } } });
    const base = await listen(app);

    const call = () => fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: BEARER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop' }),
    });
    const first = await call();
    expect(first.status).toBe(200);
    const r1 = await first.json() as any;
    const second = await call();
    expect(second.status).toBe(200);
    const r2 = await second.json() as any;
    expect(r2.client_id).toBe(r1.client_id);
    expect(r2.client_secret).not.toBe(r1.client_secret);
    expect(requests).toEqual(['/api/platform/oauth/token', '/api/internal/auth/introspect', '/api/internal/auth/introspect']);
    expect(st.rescoped).toEqual([]);
    expect(finalized).toEqual([r1.client_id, r2.client_id]);
  });

  test('invalid/expired JWT → 401 {error: "unauthorized"}, no provisioning side effects', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeSubstrate();
    const { app } = buildApp(root, { bare, substrateBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer totally-bogus', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    // No provisioning side effect: only the seed fixture's `conf` file, no keydir/ entry.
    expect(adminLsTree(bare).some(p => p.startsWith('keydir/'))).toBe(false);
  });

  test('missing Authorization header → 401', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeSubstrate();
    const { app } = buildApp(root, { bare, substrateBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  test('Substrate unreachable returns 503', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const { app } = buildApp(root, { bare, substrateBaseUrl: 'http://127.0.0.1:1' });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: BEARER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'substrate_unavailable' });
  });

  test('bad body → 400, before any introspection side effect matters', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeSubstrate();
    const { app } = buildApp(root, { bare, substrateBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: BEARER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: 'not a key', device_id: 'laptop' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe('invalid_request');
  });

  test('NLC_SUBSTRATE_BASE_URL not configured → route not mounted → 404', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const { app } = buildApp(root, { bare, substrateBaseUrl: undefined });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop' }),
    });
    expect(res.status).toBe(404);
  });

  test('client_secret never appears in a non-200 response body', async () => {
    const root = tempDir('gbrain-provep-');
    const bare = bareAdminRepo(root);
    const nc = fakeSubstrate();
    const { app } = buildApp(root, { bare, substrateBaseUrl: nc });
    const base = await listen(app);

    const res = await fetch(`${base}/api/provision`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bad-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, pubkey: PUBKEY, device_id: 'laptop' }),
    });
    const text = await res.text();
    expect(text).not.toContain('secret');
  });
});

test('provision and index status enforce the same scope before registry access', async () => {
  const root = tempDir('gbrain-provep-');
  const lookups: string[][] = [];
  const { app } = buildApp(root, { bare: bareAdminRepo(root), substrateBaseUrl: fakeSubstrate(),
    syncIdentity: async (u, c) => { lookups.push([u, c]); return 'scope1'; },
    registry: {
      indexedWorkspace: async (u, c, ws) => { lookups.push([u, c, ws]); return 'commit'; },
    },
  });
  const base = await listen(app);
  const open = (user_id?: string, cowork_id?: string) => fetch(base + '/api/provision', {
    method: 'POST', headers: {Authorization: BEARER, 'Content-Type': 'application/json'},
    body: JSON.stringify({pubkey: PUBKEY, device_id: 'pc1', user_id, cowork_id}),
  });
  const status = (cowork: string, token?: string) => fetch(base + '/api/provision/workspace-status?cowork_id=' + cowork + '&wsid=docs',
      { headers: token ? {Authorization: 'Bearer ' + token} : {} });
  expect((await open('alice')).status).toBe(400);
  expect((await open(undefined, 'mobile')).status).toBe(403);
  expect((await open('bob', 'mobile')).status).toBe(403);
  expect((await open('alice', 'other')).status).toBe(403);
  expect((await status('other', GOOD)).status).toBe(403);
  expect((await status('mobile')).status).toBe(401);
  expect((await status('mobile', 'invalid')).status).toBe(401);
  expect(lookups).toEqual([]);
  const opened = await open('alice', 'mobile');
  expect(opened.status).toBe(200);
  expect(await opened.json()).toMatchObject({...scope, git_port: 2222});
  expect(await (await status('mobile', GOOD)).json()).toMatchObject({...scope, indexed_commit: 'commit'});
  expect(lookups).toEqual([['alice', 'mobile'], ['alice', 'mobile', 'docs']]);
});
