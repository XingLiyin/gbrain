// cowork 集成 G4:`gbrain provision <user> --pubkey <file>` —— 一站式开通。
// gitolite-admin 用本地裸仓 fixture(git clone 支持纯路径,零 SSH);
// OAuth client 与 source 操作用内存 stub。
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runProvisionCore,
  type ProvisionClientOps,
  type ProvisionSourceOps,
} from '../src/commands/provision.ts';

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

interface Stubs {
  clientOps: ProvisionClientOps;
  sourceOps: ProvisionSourceOps;
  registered: Array<{ name: string; sourceId: string; federatedRead: string[] }>;
  rescoped: Array<{ clientId: string; federatedRead: string[] }>;
  capSources: string[];
  wsSources: string[];
}

function stubs(): Stubs {
  const registered: Stubs['registered'] = [];
  const rescoped: Stubs['rescoped'] = [];
  const capSources: string[] = [];
  const s: Stubs = {
    registered, rescoped, capSources, wsSources: [],
    clientOps: {
      findClientByName: async (name) =>
        registered.some(r => r.name === name) ? 'existing-client-id' : null,
      register: async (name, sourceId, federatedRead) => {
        registered.push({ name, sourceId, federatedRead });
        return { clientId: 'new-client-id', clientSecret: 's3cret' };
      },
      rescope: async (clientId, federatedRead) => { rescoped.push({ clientId, federatedRead }); },
    },
    sourceOps: {
      listWsSources: async (slug) => s.wsSources.filter(x => x.startsWith(`ws-${slug}-`)),
      ensureCapSource: async (id) => { if (!capSources.includes(id)) capSources.push(id); },
    },
  };
  return s;
}

function writePubkey(dir: string, content: string): string {
  const p = join(dir, 'alice1.pub');
  writeFileSync(p, content);
  return p;
}

const PUBKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake alice@dev';

describe('runProvisionCore', () => {
  test('first run: pubkey lands in gitolite-admin, client registered, cap source ensured', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    st.wsSources.push('ws-alice1-proj-a');

    const report = await runProvisionCore({
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server',
      teamSources: ['wiki'],
    }, st.clientOps, st.sourceOps);

    expect(adminLsTree(bare)).toContain('keydir/alice1.pub');
    expect(report.pubkey).toBe('added');
    expect(report.client.created).toBe(true);
    expect(report.client.clientSecret).toBe('s3cret');
    expect(st.capSources).toEqual(['cap-alice1']);
    // 读面 = cap 源 + 本人 ws 源(逐源枚举)+ 授权团队源
    expect(report.federatedRead).toEqual(['cap-alice1', 'ws-alice1-proj-a', 'wiki']);
    expect(report.config.user_slug).toBe('alice1');
    expect(report.config.host).toBe('git@team-server');
  });

  test('rerun is idempotent: unchanged pubkey, client rescoped not recreated', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    const opts = {
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server',
    };
    await runProvisionCore(opts, st.clientOps, st.sourceOps);

    st.wsSources.push('ws-alice1-newproj');   // 新 workspace 出现后重跑刷新读面
    const r2 = await runProvisionCore(opts, st.clientOps, st.sourceOps);
    expect(r2.pubkey).toBe('unchanged');
    expect(r2.client.created).toBe(false);
    expect(r2.client.clientSecret).toBeNull();
    expect(st.registered.length).toBe(1);
    expect(st.rescoped.length).toBe(1);
    expect(st.rescoped[0]?.federatedRead).toContain('ws-alice1-newproj');
  });

  test('changed pubkey is an update commit', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    const opts = {
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server',
    };
    await runProvisionCore(opts, st.clientOps, st.sourceOps);
    const r2 = await runProvisionCore(
      { ...opts, pubkeyPath: writePubkey(root, PUBKEY.replace('alice@dev', 'alice@new')) },
      st.clientOps, st.sourceOps,
    );
    expect(r2.pubkey).toBe('updated');
  });

  test('rejects bad slug and bad pubkey', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    const base = {
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server',
    };
    // 大写/超长/连字符 slug 全拒(命名预算:^[a-z0-9]{1,6}$)
    for (const slug of ['Alice', 'toolong7', 'a-b']) {
      await expect(runProvisionCore({ ...base, userSlug: slug }, st.clientOps, st.sourceOps))
        .rejects.toThrow();
    }
    // 非 ssh 公钥内容拒
    await expect(runProvisionCore({
      ...base, userSlug: 'bob2',
      pubkeyPath: writePubkey(root, 'not a key'),
    }, st.clientOps, st.sourceOps)).rejects.toThrow();
  });
});
