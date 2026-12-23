// cowork 集成 G3:`gbrain gitolite-sync` —— gitolite 仓发现与幂等收敛。
// 测试不依赖 SSH/真 gitolite:discover 注入 info 样本文本,cloneUrl 指向
// 本地裸仓,register/sync 用内存 stub。
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogRepoSource, configuredGeneralSource } from '../src/commands/catalog-sources.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import {
  markVanishedCatalogsUnavailable,
  parseGitoliteInfo,
  repoToSourceId,
  runGitoliteSyncCore,
  type GitoliteSyncDeps,
} from '../src/commands/gitolite-sync.ts';

test('catalog availability binds discovered repositories as text before parsing JSONB', async () => {
  const sql = sqlQueryForEngine({
    executeRaw: async <T>(query: string, params?: unknown[]): Promise<T[]> => {
      expect(query).toContain('jsonb_array_elements_text($1::text::jsonb)');
      expect(params).toEqual(['["cowork/dev","general"]']);
      return [];
    },
  } as Parameters<typeof sqlQueryForEngine>[0]);
  await markVanishedCatalogsUnavailable(sql, ['cowork/dev', 'general']);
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

/** 建一个带一个提交的裸仓,返回裸仓路径;work 仓保留用于后续追加提交。 */
function seedBareRepo(root: string, name: string): { bare: string; work: string } {
  const bare = join(root, `${name}.git`);
  const work = join(root, `${name}-work`);
  spawnSync('git', ['init', '--bare', bare], { encoding: 'utf-8' });
  spawnSync('git', ['init', work], { encoding: 'utf-8' });
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'test');
  writeFileSync(join(work, 'README.md'), `# ${name}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'seed');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'push', 'origin', 'HEAD:master');
  return { bare, work };
}

function pushNewCommit(work: string, file: string): void {
  writeFileSync(join(work, file), 'update\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', `add ${file}`);
  git(work, 'push', 'origin', 'HEAD:master');
}

// ── 纯解析 ────────────────────────────────────────────────────────────────

describe('parseGitoliteInfo', () => {
  const sample = [
    'hello gbrain-svc, this is git@server running gitolite3 3.6.12 on git 2.39.2',
    '',
    ' R W\ttesting',
    ' R  \tws/alice1/proj-a1b2c3d4',
    ' R  \tws/bob2/notes-deadbeef',
    ' R W C\tws/CREATOR/[a-z0-9-]+',   // wild repos 模式行,必须忽略
    ' R  \tws/alice1/proj-a1b2c3d4',   // 重复行,去重
  ].join('\n');

  test('extracts unique sorted ws/ repo paths, ignores pattern lines', () => {
    expect(parseGitoliteInfo(sample)).toEqual([
      'ws/alice1/proj-a1b2c3d4',
      'ws/bob2/notes-deadbeef',
    ]);
  });

  test('empty output → empty list', () => {
    expect(parseGitoliteInfo('')).toEqual([]);
  });
});

describe('repoToSourceId', () => {
  test('deterministic path ↔ id mapping', () => {
    expect(repoToSourceId('ws/alice1/proj-a1b2c3d4')).toBe('ws-alice1-proj-a1b2c3d4');
  });
  test('rejects malformed paths', () => {
    expect(repoToSourceId('ws/Alice/proj')).toBeNull();          // 大写
    expect(repoToSourceId('gitolite-admin')).toBeNull();         // 非 ws/
    expect(repoToSourceId('ws/alice1/proj/extra')).toBeNull();   // 多段
    // 超 32 字符预算
    expect(repoToSourceId(`ws/alice1/${'a'.repeat(30)}`)).toBeNull();
  });
});

// ── 收敛核心 ──────────────────────────────────────────────────────────────

interface Fixture {
  checkouts: string;
  deps: GitoliteSyncDeps;
  registered: Map<string, string>;
  syncCalls: string[];
  setRepos(repos: Record<string, string>): void; // repo path → bare dir
}

function fixture(): Fixture {
  const root = tempDir('gbrain-gitolite-');
  const checkouts = join(root, 'checkouts');
  let repoMap: Record<string, string> = {};
  const registered = new Map<string, string>();
  const syncCalls: string[] = [];
  const deps: GitoliteSyncDeps = {
    discover: async () =>
      Object.keys(repoMap).map(r => ` R  \t${r}`).join('\n'),
    cloneUrl: (repo: string) => repoMap[repo]!,
    registerSource: async (id: string, dir: string) => {
      if (registered.has(id)) return 'exists';
      registered.set(id, dir);
      return 'added';
    },
    syncSource: async (id: string) => { syncCalls.push(id); },
  };
  return { checkouts, deps, registered, syncCalls, setRepos: (r) => { repoMap = r; } };
}

describe('runGitoliteSyncCore', () => {
  test('catalog discovery derives only valid readable Cowork repositories', () => {
    const general = configuredGeneralSource({ GBRAIN_CATALOG_GENERAL_SOURCE: 'team-general' });
    expect(catalogRepoSource('general', general)).toBe('team-general');
    expect(catalogRepoSource('cowork/dev', general)).toBe('team-dev');
    expect(catalogRepoSource('cowork/ops')).toBe('team-ops');
    for (const repo of ['cowork/general', 'cowork/DEV', 'cowork/../dev', 'cowork/a-', 'cowork/' + 'a'.repeat(28)]) {
      expect(catalogRepoSource(repo, general)).toBeUndefined();
    }
    expect(catalogRepoSource('cowork/dev', 'team-dev')).toBeUndefined();
    expect(parseGitoliteInfo(' R cowork/dev')).toEqual([]);
    expect(parseGitoliteInfo(' R general\n R cowork/dev\n R W cowork/ops\n W cowork/private\n R cowork/[a-z]+', general, true))
      .toEqual(['cowork/dev', 'cowork/ops', 'general']);
  });

  test('catalog mapping discovers newly added repositories on the next run', async () => {
    const f = fixture();
    const root = tempDir('gbrain-catalog-');
    const general = 'team-general';
    const initial = { general: seedBareRepo(root, 'general').bare, 'cowork/dev': seedBareRepo(root, 'dev').bare };
    f.setRepos(initial);
    const run = () => runGitoliteSyncCore({ checkoutsDir: f.checkouts, general, netliveCatalogs: true }, f.deps);
    expect((await run()).ok).toBe(true);
    expect(f.syncCalls.sort()).toEqual(['team-dev', 'team-general']);
    f.syncCalls.length = 0;
    f.setRepos({ ...initial, 'cowork/ops': seedBareRepo(root, 'ops').bare });
    expect((await run()).ok).toBe(true);
    expect(f.syncCalls).toEqual(['team-ops']);
    f.syncCalls.length = 0;
    expect((await run()).ok).toBe(true);
    expect(f.syncCalls).toEqual([]);
  });

  test('converges: clone+register+sync → idempotent → incremental on new commit', async () => {
    const f = fixture();
    const root = tempDir('gbrain-bare-');
    const a = seedBareRepo(root, 'a');
    const b = seedBareRepo(root, 'b');
    f.setRepos({ 'ws/alice1/proj-a': a.bare, 'ws/bob2/proj-b': b.bare });

    // 第一轮:全部 clone + 注册 + sync
    const r1 = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, f.deps);
    expect(r1.ok).toBe(true);
    expect(r1.repos.map(o => o.action)).toEqual(['cloned', 'cloned']);
    expect(existsSync(join(f.checkouts, 'ws-alice1-proj-a', '.git'))).toBe(true);
    expect([...f.registered.keys()].sort()).toEqual(['ws-alice1-proj-a', 'ws-bob2-proj-b']);
    expect(f.syncCalls.sort()).toEqual(['ws-alice1-proj-a', 'ws-bob2-proj-b']);

    // 第二轮:无变化,零 sync(幂等)
    f.syncCalls.length = 0;
    const r2 = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, f.deps);
    expect(r2.ok).toBe(true);
    expect(r2.repos.map(o => o.action)).toEqual(['unchanged', 'unchanged']);
    expect(f.syncCalls).toEqual([]);

    // 第三轮:仅 a 有新 commit → 仅 a 增量 sync
    pushNewCommit(a.work, 'new.md');
    const r3 = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, f.deps);
    expect(r3.repos.find(o => o.sourceId === 'ws-alice1-proj-a')?.action).toBe('updated');
    expect(r3.repos.find(o => o.sourceId === 'ws-bob2-proj-b')?.action).toBe('unchanged');
    expect(f.syncCalls).toEqual(['ws-alice1-proj-a']);
  });

  test('retries indexing an unchanged checkout when the durable index cursor is behind', async () => {
    const f = fixture();
    const a = seedBareRepo(tempDir('gbrain-bare-'), 'a');
    f.setRepos({ 'ws/alice1/proj-a': a.bare });
    const opts = {checkoutsDir: f.checkouts};
    await runGitoliteSyncCore(opts, f.deps);
    const report = await runGitoliteSyncCore(opts, {...f.deps, indexedCommit: async () => null});
    expect(report.repos[0].action).toBe('unchanged');
    expect(report.repos[0].synced).toBe(true);
  });

  test('vanished repos are reported, not deleted', async () => {
    const f = fixture();
    const root = tempDir('gbrain-bare-');
    const a = seedBareRepo(root, 'a');
    f.setRepos({ 'ws/alice1/proj-a': a.bare });
    await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, f.deps);

    f.setRepos({});   // 仓在 gitolite 侧消失
    const r = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, f.deps);
    expect(r.vanished).toEqual(['ws-alice1-proj-a']);
    // checkout 与 source 数据都不动(删除留给运维)
    expect(existsSync(join(f.checkouts, 'ws-alice1-proj-a', '.git'))).toBe(true);
  });

  test('single repo failure does not block the rest (fail-open)', async () => {
    const f = fixture();
    const root = tempDir('gbrain-bare-');
    const b = seedBareRepo(root, 'b');
    f.setRepos({
      'ws/alice1/broken': join(root, 'no-such-repo.git'),
      'ws/bob2/proj-b': b.bare,
    });
    const r = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, f.deps);
    expect(r.ok).toBe(false);
    expect(r.repos.find(o => o.sourceId === 'ws-alice1-broken')?.action).toBe('failed');
    expect(r.repos.find(o => o.sourceId === 'ws-bob2-proj-b')?.action).toBe('cloned');
    expect(f.syncCalls).toEqual(['ws-bob2-proj-b']);
  });

  test('dry-run converges checkouts but skips sync', async () => {
    const f = fixture();
    const root = tempDir('gbrain-bare-');
    const a = seedBareRepo(root, 'a');
    f.setRepos({ 'ws/alice1/proj-a': a.bare });
    const r = await runGitoliteSyncCore({ checkoutsDir: f.checkouts, dryRun: true }, f.deps);
    expect(r.repos[0]?.action).toBe('cloned');
    expect(r.repos[0]?.synced).toBe(false);
    expect(f.syncCalls).toEqual([]);
  });

  // ── cowork M4 Task 3: device sweep hooked at the tail ─────────────────────

  test('omitting sweepDevices leaves the swept and skipped device lists empty', async () => {
    const f = fixture();
    const r = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, f.deps);
    expect(r.swept_devices).toEqual([]);
    expect(r.skipped_devices).toEqual([]);
  });

  test('sweepDevices dep result folds into the report, including skipped_devices', async () => {
    const f = fixture();
    const sweptDevices = [{ slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastActiveAt: '2026-01-01T00:00:00.000Z', ageDays: 200 }];
    const skippedDevices = [{ slug: 'carol3', deviceId: 'phone', reason: 'client_id changed since the snapshot was taken (concurrent re-provision: was "client-old", now "client-new") — skipped this round' }];
    const r = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, {
      ...f.deps,
      sweepDevices: async () => ({ swept_devices: sweptDevices, errors: [], skipped: skippedDevices }),
    });
    expect(r.swept_devices).toEqual(sweptDevices);
    expect(r.skipped_devices).toEqual(skippedDevices);
    expect(r.ok).toBe(true); // sweep succeeding doesn't change repo-convergence ok
  });

  test('sweepDevices throwing is fail-open: repo sync still succeeds, empty sweep lists', async () => {
    const f = fixture();
    const root = tempDir('gbrain-bare-');
    const a = seedBareRepo(root, 'a');
    f.setRepos({ 'ws/alice1/proj-a': a.bare });
    const r = await runGitoliteSyncCore({ checkoutsDir: f.checkouts }, {
      ...f.deps,
      sweepDevices: async () => { throw new Error('db unreachable'); },
    });
    expect(r.ok).toBe(true);
    expect(r.repos[0]?.action).toBe('cloned');
    expect(r.swept_devices).toEqual([]);
    expect(r.skipped_devices).toEqual([]);
  });
});
