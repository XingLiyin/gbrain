// cowork M4 Task 3: end-to-end wiring test for `runDeviceSweepReal` +
// `buildRealDeviceCleanupDeps` (real git + real SQL) — the pure-core tests in
// test/device-sweep.test.ts stub every side effect, so this is the one place
// that actually exercises `ensureAdminRepoReady` / git rm+commit+push /
// `DELETE FROM oauth_clients` cascade / keydir listing together. Same harness
// shapes as test/provision-registry.test.ts (PGLite) + test/provision.test.ts
// (local bare-repo gitolite-admin fixture, zero SSH).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLITE_SCHEMA_SQL } from '../src/core/pglite-schema.ts';
import { ProvisionRegistry } from '../src/core/provision-registry.ts';
import { runDeviceSweepReal, revokeDeviceCore, buildRealDeviceCleanupDeps, ensureAdminRepoReady } from '../src/commands/device-sweep.ts';
import { runProvisionCore, PROVISION_CLIENT_SCOPES, type ProvisionClientOps, type ProvisionSourceOps, type ProvisionRegistryOps } from '../src/commands/provision.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';

let db: PGlite;
let sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<any>;
let registry: ProvisionRegistry;
let oauthProvider: GBrainOAuthProvider;

beforeAll(async () => {
  db = new PGlite({ extensions: { vector, pg_trgm } });
  await db.exec(PGLITE_SCHEMA_SQL);
  sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.reduce((acc, str, i) => acc + str + (i < values.length ? `$${i + 1}` : ''), '');
    const result = await db.query(query, values as any[]);
    return result.rows;
  };
  registry = new ProvisionRegistry({ sql });
  oauthProvider = new GBrainOAuthProvider({ sql });
}, 30_000);

afterAll(async () => {
  if (db) await db.close();
}, 15_000);

beforeEach(async () => {
  await db.exec('DELETE FROM oauth_tokens; DELETE FROM oauth_clients; DELETE FROM provision_devices; DELETE FROM provision_users;');
});

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

/** Bare gitolite-admin fixture, seeded with keydir/*.pub files (mirrors
 *  test/provision.test.ts's bareAdminRepo but pre-populates keys). */
function bareAdminRepo(root: string, keydirFiles: Record<string, string>): string {
  const bare = join(root, 'gitolite-admin.git');
  const seed = join(root, 'seed');
  spawnSync('git', ['init', '--bare', bare], { encoding: 'utf-8' });
  spawnSync('git', ['init', seed], { encoding: 'utf-8' });
  git(seed, 'config', 'user.email', 't@example.com');
  git(seed, 'config', 'user.name', 't');
  writeFileSync(join(seed, 'conf'), '');
  for (const [name, content] of Object.entries(keydirFiles)) {
    const dir = join(seed, 'keydir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  spawnSync('git', ['-C', seed, 'add', '.'], { encoding: 'utf-8' });
  git(seed, 'commit', '-m', 'seed', '--allow-empty');
  git(seed, 'remote', 'add', 'origin', bare);
  git(seed, 'push', 'origin', 'HEAD:master');
  return bare;
}

function adminLsTree(bare: string): string[] {
  const r = spawnSync('git', ['-C', bare, 'ls-tree', '-r', 'HEAD', '--name-only'], { encoding: 'utf-8' });
  return (r.stdout ?? '').trim().split('\n').filter(Boolean);
}

async function seedUser(id: string, slug: string) {
  await sql`INSERT INTO provision_users (netcowork_user_id, slug, username) VALUES (${id}, ${slug}, ${slug})`;
}

async function seedClient(clientId: string, name: string) {
  await sql`
    INSERT INTO oauth_clients (client_id, client_name, grant_types, scope, token_endpoint_auth_method, client_id_issued_at)
    VALUES (${clientId}, ${name}, ${['client_credentials']}, ${'read,write'}, ${'client_secret_post'}, ${Math.floor(Date.now() / 1000)})
  `;
}

async function seedToken(clientId: string, ageDays: number) {
  const createdAt = new Date(Date.now() - ageDays * 24 * 3600 * 1000);
  await sql`
    INSERT INTO oauth_tokens (token_hash, token_type, client_id, expires_at, created_at)
    VALUES (${`th-${clientId}-${ageDays}`}, ${'access'}, ${clientId}, ${9999999999}, ${createdAt})
  `;
}

describe('runDeviceSweepReal (end-to-end: PGLite + real git admin repo)', () => {
  test('a stale device is fully cleaned: client+tokens gone, keydir pub gone from the pushed repo, registry retired', async () => {
    const root = tempDir('gbrain-sweep-');
    const bare = bareAdminRepo(root, { 'alice1@laptop.pub': 'ssh-ed25519 AAAA fake\n' });
    const workDir = join(root, 'admin-work');

    await seedUser('nc-1', 'alice1');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
    // I1: sweep's activity signal is now MAX(last_active_at, last_provisioned_at,
    // token issuance) — backdate last_provisioned_at (upsertDevice defaults it
    // to "now") so this fixture actually represents a long-dormant device,
    // not one masked alive by its own fresh provisioning timestamp.
    await sql`UPDATE provision_devices SET last_provisioned_at = ${new Date(Date.now() - 250 * 24 * 3600 * 1000)} WHERE user_id = ${'nc-1'} AND device_id = ${'laptop'}`;
    await seedClient('client-a', 'alice1@laptop');
    await seedToken('client-a', 200); // way stale

    const report = await runDeviceSweepReal({ sql, workDir, adminUrl: bare, staleDays: 90 });

    expect(report.swept_devices.map(d => `${d.slug}@${d.deviceId}`)).toEqual(['alice1@laptop']);
    expect(report.errors).toEqual([]);

    const clientRows = await sql`SELECT client_id FROM oauth_clients WHERE client_id = ${'client-a'}`;
    expect(clientRows).toEqual([]);
    const tokenRows = await sql`SELECT token_hash FROM oauth_tokens WHERE client_id = ${'client-a'}`;
    expect(tokenRows).toEqual([]); // cascade

    expect(adminLsTree(bare)).not.toContain('keydir/alice1@laptop.pub');

    const device = await registry.getDevice('nc-1', 'laptop');
    expect(device?.retiredAt).toBeInstanceOf(Date);
  });

  test('a recently-active device (fresh token) is left completely untouched', async () => {
    const root = tempDir('gbrain-sweep-');
    const bare = bareAdminRepo(root, { 'bob2@phone.pub': 'ssh-ed25519 AAAA fake\n' });
    const workDir = join(root, 'admin-work');

    await seedUser('nc-2', 'bob2');
    await registry.upsertDevice('nc-2', 'phone', { clientId: 'client-b', pubkeyFp: 'fp-b' });
    await seedClient('client-b', 'bob2@phone');
    await seedToken('client-b', 5); // recent

    const report = await runDeviceSweepReal({ sql, workDir, adminUrl: bare, staleDays: 90 });

    expect(report.swept_devices).toEqual([]);
    const clientRows = await sql`SELECT client_id FROM oauth_clients WHERE client_id = ${'client-b'}`;
    expect(clientRows.length).toBe(1);
    expect(adminLsTree(bare)).toContain('keydir/bob2@phone.pub');
  });

  test('legacy_keys: a real pre-device G4-era keydir/<slug>.pub file survives the sweep and is reported', async () => {
    const root = tempDir('gbrain-sweep-');
    const bare = bareAdminRepo(root, { 'carol3.pub': 'ssh-ed25519 AAAA fake\n' });
    const workDir = join(root, 'admin-work');

    await seedUser('nc-3', 'carol3'); // known slug, but NO provision_devices row at all

    const report = await runDeviceSweepReal({ sql, workDir, adminUrl: bare, staleDays: 90 });

    expect(report.legacy_keys).toEqual([{ file: 'carol3.pub', slug: 'carol3' }]);
    // v1: report only, never auto-removed.
    expect(adminLsTree(bare)).toContain('keydir/carol3.pub');
  });
});

describe('revokeDeviceCore against the real admin-repo cleanup deps (backs `gbrain provision revoke`)', () => {
  test('immediately revokes one named device regardless of activity/age', async () => {
    const root = tempDir('gbrain-sweep-');
    const bare = bareAdminRepo(root, { 'dave4@tablet.pub': 'ssh-ed25519 AAAA fake\n' });
    const workDir = join(root, 'admin-work');

    await seedUser('nc-4', 'dave4');
    await registry.upsertDevice('nc-4', 'tablet', { clientId: 'client-d', pubkeyFp: 'fp-d' });
    await seedClient('client-d', 'dave4@tablet');
    await seedToken('client-d', 1); // freshly active — revoke doesn't care, it's explicit

    ensureAdminRepoReady(bare, workDir);
    const deps = buildRealDeviceCleanupDeps({ sql, workDir });
    const result = await revokeDeviceCore(
      { slug: 'dave4', deviceId: 'tablet' },
      { getDevice: (s, d) => registry.getDeviceBySlug(s, d).then(dev => (dev ? { clientId: dev.clientId } : null)) },
      deps,
    );

    expect(result).toEqual({ clientId: 'client-d' });
    const clientRows = await sql`SELECT client_id FROM oauth_clients WHERE client_id = ${'client-d'}`;
    expect(clientRows).toEqual([]);
    expect(adminLsTree(bare)).not.toContain('keydir/dave4@tablet.pub');
    expect((await registry.getDevice('nc-4', 'tablet'))?.retiredAt).toBeInstanceOf(Date);
  });

  test('throws for an unknown device — no partial cleanup', async () => {
    const root = tempDir('gbrain-sweep-');
    const bare = bareAdminRepo(root, {});
    const workDir = join(root, 'admin-work');
    ensureAdminRepoReady(bare, workDir);
    const deps = buildRealDeviceCleanupDeps({ sql, workDir });
    await expect(revokeDeviceCore(
      { slug: 'ghost5', deviceId: 'nope' },
      { getDevice: async () => null },
      deps,
    )).rejects.toThrow(/ghost5/);
  });
});

// ── cowork M4 final-review C1 fix: sweep → re-provision must NOT 500 ───────
//
// Real PGLite + real oauth-provider + real git admin repo end to end — no
// stub registryOps. Pre-fix, the production wiring (`provision.ts` CLI /
// `serve-http.ts` HTTP endpoint) called `getDeviceBySlug` (which returns
// retired rows), so runProvisionCore's "device rerun" branch tried to
// rescope/rotate a client_id whose OAuth client the sweep had already
// DELETEd — throwing "No OAuth client found" (oauth-provider.ts). This test
// wires runProvisionCore exactly like production (registryOps.getDevice ->
// `registry.getActiveDeviceBySlug`) and proves the whole real-deps path
// survives a sweep-then-reprovision cycle.
//
// final-review-round-2: `clientOps.register` below MUST pass
// `PROVISION_CLIENT_SCOPES` (imported from provision.ts, the same constant
// the real CLI/HTTP wiring uses) rather than a test-local scope string — a
// hand-typed literal here would have quietly matched the pre-fix
// `'read,write'` production bug (or drifted from a future production
// change) without ever failing, exactly the "stub cover" pattern that let
// that bug ship silently in the first place.
const PUBKEY_1 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake1 alice@laptop';
const PUBKEY_2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake2 alice@laptop';

function realProvisionOps(): { clientOps: ProvisionClientOps; sourceOps: ProvisionSourceOps; registryOps: ProvisionRegistryOps } {
  return {
    clientOps: {
      register: async (name, sourceId, federatedRead) => {
        const { clientId, clientSecret } = await oauthProvider.registerClientManual(
          name, ['client_credentials'], PROVISION_CLIENT_SCOPES, [], sourceId, federatedRead,
        );
        return { clientId, clientSecret: clientSecret ?? null };
      },
      rescope: async (clientId, federatedRead) => { await oauthProvider.rescopeClient(clientId, { federatedRead }); },
      rotate: async (clientId) => {
        const { clientSecret } = await oauthProvider.rotateClientSecret(clientId);
        return { clientSecret };
      },
    },
    // Cap/ws source bookkeeping is orthogonal to the retired-row lookup bug
    // under test, but `oauth_clients.source_id` has a real FK into `sources`
    // (registerClientManual INSERTs it) — a minimal row satisfies that.
    sourceOps: {
      listWsSources: async () => [],
      ensureCapSource: async (id) => {
        await sql`INSERT INTO sources (id, name) VALUES (${id}, ${id}) ON CONFLICT (id) DO NOTHING`;
      },
    },
    registryOps: {
      // THE FIX under test: active-only lookup, same as the real production
      // wiring in provision.ts / serve-http.ts post-C1-fix.
      getDevice: async (slug, deviceId) => {
        const device = await registry.getActiveDeviceBySlug(slug, deviceId);
        return device ? { clientId: device.clientId } : null;
      },
      recordDevice: async (slug, deviceId, info) => { await registry.upsertDeviceBySlug(slug, deviceId, info); },
    },
  };
}

describe('C1 regression: sweep-cleaned device re-provisions cleanly (real PGLite + real oauth-provider + real git)', () => {
  test('device gets swept (client deleted, row retired), then re-provisioning succeeds with a NEW client_id and un-retires the row', async () => {
    const root = tempDir('gbrain-c1-');
    const bare = bareAdminRepo(root, {});
    const workDir = join(root, 'admin-work');
    await sql`INSERT INTO provision_users (netcowork_user_id, slug, username) VALUES (${'cli:alice1'}, ${'alice1'}, ${'alice1'})`;
    const ops = realProvisionOps();

    // ── First provision: brand-new device, real client registered. ──────────
    const keyPath1 = join(root, 'key1.pub');
    writeFileSync(keyPath1, PUBKEY_1);
    const first = await runProvisionCore(
      {
        userSlug: 'alice1',
        pubkeyPath: keyPath1,
        deviceId: 'laptop',
        adminUrl: bare,
        workDir,
        hostLabel: 'git@localhost',
      },
      ops.clientOps, ops.sourceOps, ops.registryOps,
    );
    expect(first.client.created).toBe(true);
    const firstClientId = first.client.clientId;
    const firstClientRows = await sql`SELECT client_id FROM oauth_clients WHERE client_id = ${firstClientId}`;
    expect(firstClientRows.length).toBe(1);

    // ── Sweep: staleDays=0 so this just-provisioned, never-active device is
    // immediately over threshold (real wall-clock time elapsed > 0ms; no
    // token was ever issued, so the activity signal is last_provisioned_at,
    // already in the past by the time sweep runs). Real deleteClientAndTokens
    // + real keydir git rm+commit+push + real retireDevice. ──────────────────
    const sweepReport = await runDeviceSweepReal({ sql, workDir, adminUrl: bare, staleDays: 0 });
    expect(sweepReport.errors).toEqual([]);
    expect(sweepReport.swept_devices.map(d => `${d.slug}@${d.deviceId}`)).toContain('alice1@laptop');

    const deletedClientRows = await sql`SELECT client_id FROM oauth_clients WHERE client_id = ${firstClientId}`;
    expect(deletedClientRows).toEqual([]); // real DELETE, cascaded to oauth_tokens
    const retiredDevice = await registry.getDevice('cli:alice1', 'laptop');
    expect(retiredDevice?.retiredAt).toBeInstanceOf(Date);
    expect(retiredDevice?.clientId).toBe(firstClientId); // registry keeps the old (now-dead) client_id for audit

    // ── Re-provision the SAME (slug, device): pre-fix, registryOps.getDevice
    // (getDeviceBySlug) would still see this retired row and route into the
    // "rerun" branch, which calls rescope/rotate against `firstClientId` —
    // an oauth_clients row that no longer exists — throwing "No OAuth client
    // found". Post-fix (getActiveDeviceBySlug), this must resolve cleanly via
    // the REGISTER branch instead. ──────────────────────────────────────────
    const keyPath2 = join(root, 'key2.pub');
    writeFileSync(keyPath2, PUBKEY_2);
    const second = await runProvisionCore(
      {
        userSlug: 'alice1',
        pubkeyPath: keyPath2,
        deviceId: 'laptop',
        adminUrl: bare,
        workDir,
        hostLabel: 'git@localhost',
      },
      ops.clientOps, ops.sourceOps, ops.registryOps,
    );

    expect(second.client.created).toBe(true); // register branch, not rerun
    expect(second.client.clientId).not.toBe(firstClientId); // brand-new client_id
    const secondClientRows = await sql`SELECT client_id FROM oauth_clients WHERE client_id = ${second.client.clientId}`;
    expect(secondClientRows.length).toBe(1);

    const finalDevice = await registry.getDevice('cli:alice1', 'laptop');
    expect(finalDevice?.retiredAt).toBeNull(); // un-retired
    expect(finalDevice?.clientId).toBe(second.client.clientId);
    expect(adminLsTree(bare)).toContain('keydir/alice1@laptop.pub'); // new pubkey landed
  });
});

// ── cowork M4 final-fix-wave I1: token-exchange activity bump (integration) ─

describe('I1: client_credentials exchange bumps provision_devices.last_active_at', () => {
  test('a successful token exchange durably bumps last_active_at, and that alone keeps the device out of a sweep whose token history is empty', async () => {
    const root = tempDir('gbrain-i1-');
    const bare = bareAdminRepo(root, { 'bob9@phone.pub': 'ssh-ed25519 AAAA fake\n' });
    const workDir = join(root, 'admin-work');

    await seedUser('nc-9', 'bob9');
    const { clientId, clientSecret } = await oauthProvider.registerClientManual(
      'bob9@phone', ['client_credentials'], PROVISION_CLIENT_SCOPES,
    );
    await registry.upsertDevice('nc-9', 'phone', { clientId, pubkeyFp: 'fp-9' });

    // Backdate last_provisioned_at far past the stale threshold and confirm
    // there is NO oauth_tokens history at all (simulates: device provisioned
    // long ago, then the server restarted and sweepExpiredTokens() wiped
    // every token row — the pre-I1 activity signal would now be blind).
    await sql`UPDATE provision_devices SET last_provisioned_at = ${new Date(Date.now() - 200 * 24 * 3600 * 1000)} WHERE user_id = ${'nc-9'} AND device_id = ${'phone'}`;
    const tokenRowsBefore = await sql`SELECT * FROM oauth_tokens WHERE client_id = ${clientId}`;
    expect(tokenRowsBefore).toEqual([]);

    const before = await registry.getDevice('nc-9', 'phone');
    expect(before?.lastActiveAt).toBeNull();

    // The real exchange — exercises GBrainOAuthProvider.exchangeClientCredentials's
    // fail-open UPDATE provision_devices SET last_active_at = now() bump.
    const tokens = await oauthProvider.exchangeClientCredentials(clientId, clientSecret!, PROVISION_CLIENT_SCOPES);
    expect(tokens.access_token).toBeTruthy();

    const after = await registry.getDevice('nc-9', 'phone');
    expect(after?.lastActiveAt).toBeInstanceOf(Date);
    expect(after!.lastActiveAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);

    // Sweep with a fresh oauth_tokens table (post-restart reality) — the
    // durable last_active_at bump alone must be enough to keep this device
    // alive despite a 200-day-old last_provisioned_at and zero token rows.
    const report = await runDeviceSweepReal({ sql, workDir, adminUrl: bare, staleDays: 90 });
    expect(report.swept_devices.map(d => `${d.slug}@${d.deviceId}`)).not.toContain('bob9@phone');
    const stillThere = await sql`SELECT client_id FROM oauth_clients WHERE client_id = ${clientId}`;
    expect(stillThere.length).toBe(1);
  });

  test('a token exchange for a client_id with no matching provision_devices row is a harmless no-op (fail-open)', async () => {
    // Not every client_credentials client is a cowork-provisioned device —
    // the UPDATE should just affect 0 rows, never throw, never block issuance.
    const { clientId, clientSecret } = await oauthProvider.registerClientManual(
      'standalone-agent', ['client_credentials'], 'read',
    );
    const tokens = await oauthProvider.exchangeClientCredentials(clientId, clientSecret!, 'read');
    expect(tokens.access_token).toBeTruthy();
  });
});
