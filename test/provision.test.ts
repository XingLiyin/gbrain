// cowork 集成 G4 + M4 设备化:`gbrain provision <user> --pubkey <file> [--device <id>]`
// —— 一站式开通,设备维度(spec §1/§2)。
// gitolite-admin 用本地裸仓 fixture(git clone 支持纯路径,零 SSH);
// OAuth client / source / provision registry 操作用内存 stub。
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runProvisionCore,
  parseRevokeTarget,
  publicGitEndpoint,
  type ProvisionClientOps,
  type ProvisionSourceOps,
  type ProvisionRegistryOps,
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

function bareAdminRepo(root: string, writerKey?: string, prefix = 'ckey-'): string {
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
  if (writerKey) {
    mkdirSync(join(seed, 'keydir'));
    writeFileSync(join(seed, 'keydir', prefix + 'c'.repeat(32) + '.pub'), writerKey);
  }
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

interface RecordedDevice {
  slug: string;
  deviceId: string;
  clientId: string;
  pubkeyFp: string;
  deviceName?: string;
}

interface Stubs {
  clientOps: ProvisionClientOps;
  sourceOps: ProvisionSourceOps;
  registryOps: ProvisionRegistryOps;
  registered: Array<{ name: string; sourceId: string; federatedRead: string[] }>;
  rescoped: Array<{ clientId: string; federatedRead: string[] }>;
  rotated: Array<{ clientId: string }>;
  devices: RecordedDevice[];
  capSources: string[];
  wsSources: string[];
}

function stubs(): Stubs {
  const registered: Stubs['registered'] = [];
  const rescoped: Stubs['rescoped'] = [];
  const rotated: Stubs['rotated'] = [];
  const devices: RecordedDevice[] = [];
  const capSources: string[] = [];
  let nextClientId = 0;
  let nextSecret = 0;
  const s: Stubs = {
    registered, rescoped, rotated, devices, capSources, wsSources: [],
    clientOps: {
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
    },
    sourceOps: {
      listWsSources: async (slug) => s.wsSources.filter(x => x.startsWith(`ws-${slug}-`)),
      ensureCapSource: async (id) => { if (!capSources.includes(id)) capSources.push(id); },
    },
    registryOps: {
      getDevice: async (slug, deviceId) => {
        const rec = devices.find(d => d.slug === slug && d.deviceId === deviceId);
        return rec ? { clientId: rec.clientId } : null;
      },
      recordDevice: async (slug, deviceId, info) => {
        const idx = devices.findIndex(d => d.slug === slug && d.deviceId === deviceId);
        const row: RecordedDevice = { slug, deviceId, ...info };
        if (idx >= 0) devices[idx] = row; else devices.push(row);
      },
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

test('published Git SSH endpoint is independent of the internal route', () => {
  expect(publicGitEndpoint('git@localhost', {})).toEqual({hostLabel: 'git@localhost', gitPort: 2222});
  expect(publicGitEndpoint('git@localhost', {
    GBRAIN_GITOLITE_PUBLIC_HOST: 'git@brain.example.org', GBRAIN_GITOLITE_PUBLIC_PORT: '2222',
  })).toEqual({hostLabel: 'git@brain.example.org', gitPort: 2222});
  for (const raw of ['1', '65535']) {
    expect(publicGitEndpoint('git@localhost', {GBRAIN_GITOLITE_PUBLIC_PORT: raw}).gitPort).toBe(Number(raw));
  }
  for (const raw of ['', '0', '-1', '65536', '22.1', '2e3', 'ssh']) {
    expect(() => publicGitEndpoint('git@localhost', {GBRAIN_GITOLITE_PUBLIC_PORT: raw})).toThrow();
  }
});

describe('runProvisionCore', () => {
  test.each(['cowork', 'general'])('a %s public key cannot double as a personal device key', async scope => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root, PUBKEY.split(' ').slice(0, 2).join(' '), scope === 'general' ? 'gkey-' : 'ckey-');
    const st = stubs();
    await expect(runProvisionCore({
      userSlug: 'alice1', pubkeyPath: writePubkey(root, PUBKEY), adminUrl: bare,
      workDir: join(root, 'admin-work'), hostLabel: 'git@team-server', gitPort: 2222,
      teamSources: [],
    }, st.clientOps, st.sourceOps, st.registryOps)).rejects.toThrow(scope + ' key');
    expect(adminLsTree(bare)).not.toContain('keydir/alice1@cli.pub');
    expect(st.registered).toHaveLength(0);
  });

  test('first run: pubkey lands in gitolite-admin under <slug>@<device>.pub, client registered, cap source ensured', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    st.wsSources.push('ws-alice1-proj-a');

    const report = await runProvisionCore({
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server', gitPort: 2222,
      teamSources: ['wiki'],
    }, st.clientOps, st.sourceOps, st.registryOps);

    // No --device given: defaults to "cli".
    expect(adminLsTree(bare)).toContain('keydir/alice1@cli.pub');
    expect(report.deviceId).toBe('cli');
    expect(report.pubkey).toBe('added');
    expect(report.client.created).toBe(true);
    expect(report.client.clientSecret).toBe('secret-initial-1');
    expect(st.capSources).toEqual(['cap-alice1']);
    // 读面 = cap 源 + 本人 ws 源(逐源枚举)+ 授权团队源
    expect(report.federatedRead).toEqual(['cap-alice1', 'ws-alice1-proj-a', 'wiki']);
    expect(report.config.user_slug).toBe('alice1');
    expect(report.config.device_id).toBe('cli');
    expect(report.config.host).toBe('git@team-server');
    // registry recorded AFTER the external side effects succeeded (spec §2).
    expect(st.devices).toEqual([{
      slug: 'alice1', deviceId: 'cli', clientId: 'client-1',
      pubkeyFp: expect.any(String), deviceName: undefined,
    }]);
  });

  // cowork M4 final-fix-wave C2 — mcp_url is the real MCP endpoint
  // (<origin>/mcp, gbrain only mounts POST /mcp there), distinct from
  // gbrain_url which stays the bare origin (also the OAuth issuer URL).
  test('config.mcp_url is gbrainUrl + "/mcp" when gbrainUrl is set, null when it is not', async () => {
    const root = tempDir('gbrain-prov-');
    const st = stubs();

    const withUrl = await runProvisionCore({
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bareAdminRepo(root),
      workDir: join(root, 'admin-work-1'),
      hostLabel: 'git@team-server', gitPort: 2222,
      gbrainUrl: 'https://gbrain.example.com',
    }, st.clientOps, st.sourceOps, st.registryOps);
    expect(withUrl.config.gbrain_url).toBe('https://gbrain.example.com');
    expect(withUrl.config.mcp_url).toBe('https://gbrain.example.com/mcp');

    const root2 = tempDir('gbrain-prov-');
    const st2 = stubs();
    const withoutUrl = await runProvisionCore({
      userSlug: 'bob2',
      pubkeyPath: writePubkey(root2, PUBKEY),
      adminUrl: bareAdminRepo(root2),
      workDir: join(root2, 'admin-work-2'),
      hostLabel: 'git@team-server', gitPort: 2222,
    }, st2.clientOps, st2.sourceOps, st2.registryOps);
    expect(withoutUrl.config.gbrain_url).toBeNull();
    expect(withoutUrl.config.mcp_url).toBeNull();
  });

  test('same device rerun is idempotent on pubkey but ROTATES the client secret', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    const opts = {
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server', gitPort: 2222,
    };
    const r1 = await runProvisionCore(opts, st.clientOps, st.sourceOps, st.registryOps);

    st.wsSources.push('ws-alice1-newproj');   // 新 workspace 出现后重跑刷新读面
    const r2 = await runProvisionCore(opts, st.clientOps, st.sourceOps, st.registryOps);

    expect(r2.pubkey).toBe('unchanged');
    expect(r2.client.created).toBe(false);
    expect(r2.client.clientId).toBe(r1.client.clientId); // client_id stable across rotate
    expect(r2.client.clientSecret).not.toBeNull();
    expect(r2.client.clientSecret).not.toBe(r1.client.clientSecret); // rotated == changed
    expect(st.registered.length).toBe(1);   // only the first run registers a new client
    expect(st.rescoped.length).toBe(1);     // only the rerun rescopes (device-hit branch)
    expect(st.rotated.length).toBe(1);      // only the rerun rotates
    expect(st.rescoped[0]?.federatedRead).toContain('ws-alice1-newproj');
    expect(st.rotated[0]?.clientId).toBe(r1.client.clientId);
  });

  test('a DIFFERENT device for the same user gets its own client and keydir entry, independent of the first', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    const base = {
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server', gitPort: 2222,
    };
    const laptop = await runProvisionCore({ ...base, deviceId: 'laptop' }, st.clientOps, st.sourceOps, st.registryOps);
    const phone = await runProvisionCore({ ...base, deviceId: 'phone', deviceName: 'Alice Phone' }, st.clientOps, st.sourceOps, st.registryOps);

    expect(laptop.client.created).toBe(true);
    expect(phone.client.created).toBe(true);
    expect(laptop.client.clientId).not.toBe(phone.client.clientId);
    expect(adminLsTree(bare)).toContain('keydir/alice1@laptop.pub');
    expect(adminLsTree(bare)).toContain('keydir/alice1@phone.pub');
    // Rerunning "laptop" must not rotate/rescope "phone"'s client.
    const laptopAgain = await runProvisionCore({ ...base, deviceId: 'laptop' }, st.clientOps, st.sourceOps, st.registryOps);
    expect(laptopAgain.client.clientId).toBe(laptop.client.clientId);
    expect(st.rotated.map(r => r.clientId)).toEqual([laptop.client.clientId]);
    expect(st.devices.find(d => d.deviceId === 'phone')?.deviceName).toBe('Alice Phone');
  });

  test('changed pubkey for the same device is an update commit', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    const opts = {
      userSlug: 'alice1',
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server', gitPort: 2222,
    };
    await runProvisionCore(opts, st.clientOps, st.sourceOps, st.registryOps);
    const r2 = await runProvisionCore(
      { ...opts, pubkeyPath: writePubkey(root, PUBKEY.replace('alice@dev', 'alice@new')) },
      st.clientOps, st.sourceOps, st.registryOps,
    );
    expect(r2.pubkey).toBe('updated');
  });

  test('rejects bad slug, bad device id, and bad pubkey', async () => {
    const root = tempDir('gbrain-prov-');
    const bare = bareAdminRepo(root);
    const st = stubs();
    const base = {
      pubkeyPath: writePubkey(root, PUBKEY),
      adminUrl: bare,
      workDir: join(root, 'admin-work'),
      hostLabel: 'git@team-server', gitPort: 2222,
    };
    // 大写/超长/连字符 slug 全拒(命名预算:^[a-z0-9]{1,6}$)
    for (const slug of ['Alice', 'toolong7', 'a-b']) {
      await expect(runProvisionCore({ ...base, userSlug: slug }, st.clientOps, st.sourceOps, st.registryOps))
        .rejects.toThrow();
    }
    // 非法 device id(空白/@/大写/超长)全拒
    for (const deviceId of ['', 'My Laptop', 'a@b', 'UPPER', 'x'.repeat(33)]) {
      await expect(runProvisionCore({ ...base, userSlug: 'bob2', deviceId }, st.clientOps, st.sourceOps, st.registryOps))
        .rejects.toThrow();
    }
    // 非 ssh 公钥内容拒
    await expect(runProvisionCore({
      ...base, userSlug: 'bob2',
      pubkeyPath: writePubkey(root, 'not a key'),
    }, st.clientOps, st.sourceOps, st.registryOps)).rejects.toThrow();
  });
});

describe('parseRevokeTarget (cowork M4 Task 3 code-review Minor fix — explicit `gbrain provision revoke <slug>@<device>` parsing)', () => {
  test('a well-formed target parses cleanly', () => {
    expect(parseRevokeTarget('alice1@laptop')).toEqual({ ok: true, slug: 'alice1', deviceId: 'laptop' });
  });

  test('missing argument is rejected', () => {
    const r = parseRevokeTarget(undefined);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/missing/i);
  });

  test('no "@" at all is rejected, not silently treated as a bare device/slug', () => {
    const r = parseRevokeTarget('alice1laptop');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('exactly one "@"');
  });

  test('MULTIPLE "@" (e.g. "x@y@z") is explicitly rejected, not silently split on the first "@"', () => {
    const r = parseRevokeTarget('alice1@laptop@extra');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('exactly one "@"');
      // Must not silently accept "laptop@extra" as the device id — that
      // would be exactly the "silently split on the first @" bug this
      // fix exists to prevent.
      expect(r.error).not.toContain('invalid device id');
    }
  });

  test('a slug that fails USER_SLUG_RE (uppercase) is rejected with a friendly message naming the bad segment', () => {
    const r = parseRevokeTarget('Alice1@laptop');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('invalid user slug "Alice1"');
  });

  test('a slug that fails USER_SLUG_RE (too long / has a hyphen) is rejected', () => {
    for (const bad of ['toolong7@laptop', 'al-ice@laptop']) {
      const r = parseRevokeTarget(bad);
      expect(r.ok).toBe(false);
    }
  });

  test('a device id that fails DEVICE_ID_RE (empty, uppercase, too long) is rejected with a friendly message', () => {
    for (const bad of ['alice1@', 'alice1@UPPER', `alice1@${'x'.repeat(33)}`]) {
      const r = parseRevokeTarget(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/invalid device id|exactly one/);
    }
  });
});
