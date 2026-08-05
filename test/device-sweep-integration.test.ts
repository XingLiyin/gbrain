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

let db: PGlite;
let sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<any>;
let registry: ProvisionRegistry;

beforeAll(async () => {
  db = new PGlite({ extensions: { vector, pg_trgm } });
  await db.exec(PGLITE_SCHEMA_SQL);
  sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.reduce((acc, str, i) => acc + str + (i < values.length ? `$${i + 1}` : ''), '');
    const result = await db.query(query, values as any[]);
    return result.rows;
  };
  registry = new ProvisionRegistry({ sql });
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
