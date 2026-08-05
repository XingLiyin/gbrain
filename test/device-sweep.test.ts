// cowork M4 Task 3: device sweep (gitolite-sync 轮尾) + `provision revoke`'s
// shared cleanup core. Pure deps-injected core (mirrors provision.test.ts's
// runProvisionCore convention) — no DB, no git; stub every side effect.
import { describe, expect, test } from 'bun:test';
import {
  cleanupDevice,
  revokeDeviceCore,
  sweepStaleDevicesCore,
  LEGACY_KEY_RE,
  type DeviceCleanupDeps,
  type DeviceSweepDeps,
  type SweepableDevice,
} from '../src/commands/device-sweep.ts';

interface Recorder {
  deletedClients: string[];
  removedPubs: Array<{ slug: string; deviceId: string }>;
  retired: Array<{ slug: string; deviceId: string }>;
  pubPresence: Set<string>; // `${slug}@${deviceId}` keys that "exist" in keydir
}

function recorder(): Recorder {
  return { deletedClients: [], removedPubs: [], retired: [], pubPresence: new Set() };
}

function cleanupDeps(r: Recorder, opts?: { failOn?: 'delete' | 'removePub' | 'retire' }): DeviceCleanupDeps {
  return {
    deleteClientAndTokens: async (clientId) => {
      if (opts?.failOn === 'delete') throw new Error(`delete failed for ${clientId}`);
      r.deletedClients.push(clientId);
    },
    removeKeydirPub: async (slug, deviceId) => {
      if (opts?.failOn === 'removePub') throw new Error(`rm failed for ${slug}@${deviceId}`);
      const key = `${slug}@${deviceId}`;
      const existed = r.pubPresence.has(key);
      r.pubPresence.delete(key);
      r.removedPubs.push({ slug, deviceId });
      return existed ? 'removed' : 'absent';
    },
    retireDevice: async (slug, deviceId) => {
      if (opts?.failOn === 'retire') throw new Error(`retire failed for ${slug}@${deviceId}`);
      r.retired.push({ slug, deviceId });
    },
  };
}

describe('cleanupDevice', () => {
  test('runs delete-client, remove-pub, retire in that order', async () => {
    const r = recorder();
    r.pubPresence.add('alice1@laptop');
    const calls: string[] = [];
    const deps: DeviceCleanupDeps = {
      deleteClientAndTokens: async () => { calls.push('delete'); },
      removeKeydirPub: async () => { calls.push('removePub'); return 'removed'; },
      retireDevice: async () => { calls.push('retire'); },
    };
    await cleanupDevice({ slug: 'alice1', deviceId: 'laptop', clientId: 'client-a' }, deps);
    expect(calls).toEqual(['delete', 'removePub', 'retire']);
  });
});

describe('revokeDeviceCore (backs `gbrain provision revoke <slug>@<device>`)', () => {
  test('looks up the client via the registry, then runs the same cleanup as sweep', async () => {
    const r = recorder();
    r.pubPresence.add('alice1@laptop');
    const result = await revokeDeviceCore(
      { slug: 'alice1', deviceId: 'laptop' },
      { getDevice: async (slug, deviceId) => (slug === 'alice1' && deviceId === 'laptop' ? { clientId: 'client-a' } : null) },
      cleanupDeps(r),
    );
    expect(result).toEqual({ clientId: 'client-a' });
    expect(r.deletedClients).toEqual(['client-a']);
    expect(r.removedPubs).toEqual([{ slug: 'alice1', deviceId: 'laptop' }]);
    expect(r.retired).toEqual([{ slug: 'alice1', deviceId: 'laptop' }]);
  });

  test('throws a clear "not found" for an unknown (slug, device) pair — no side effects run', async () => {
    const r = recorder();
    await expect(revokeDeviceCore(
      { slug: 'ghost', deviceId: 'nope' },
      { getDevice: async () => null },
      cleanupDeps(r),
    )).rejects.toThrow(/ghost/);
    expect(r.deletedClients).toEqual([]);
    expect(r.removedPubs).toEqual([]);
    expect(r.retired).toEqual([]);
  });
});

describe('sweepStaleDevicesCore', () => {
  const STALE_DAYS = 90;
  const NOW = new Date('2026-08-05T00:00:00Z');
  const oldDate = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * 24 * 3600 * 1000);

  /**
   * Default `getCurrentDevice`: re-reads as "unchanged from the snapshot"
   * (same client_id, not retired) — matches the no-concurrency-during-sweep
   * common case for every existing test below. Tests exercising the
   * anti-race guard override this explicitly.
   */
  function baseDeps(
    r: Recorder,
    active: SweepableDevice[],
    tokenIssued: Record<string, Date | null>,
    keydirFiles: string[] = [],
    knownSlugs: string[] = [],
  ): DeviceSweepDeps {
    return {
      ...cleanupDeps(r),
      listActiveDevices: async () => active,
      lastTokenIssuedAt: async (clientId) => tokenIssued[clientId] ?? null,
      listKeydirFiles: async () => keydirFiles,
      listKnownSlugs: async () => knownSlugs,
      getCurrentDevice: async (slug, deviceId) => {
        const match = active.find(d => d.slug === slug && d.deviceId === deviceId);
        return match ? { clientId: match.clientId, retiredAt: null } : null;
      },
      now: () => NOW,
    };
  }

  test('a device whose last token issuance is within the stale window is left untouched', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(200) },
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, { 'client-a': oldDate(10) }), // recent token → active
    );
    expect(report.swept_devices).toEqual([]);
    expect(r.deletedClients).toEqual([]);
  });

  test('a device with NO token history falls back to last_provisioned_at as the activity signal', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(200) }, // no tokens, old provision
      { slug: 'bob2', deviceId: 'phone', clientId: 'client-b', lastProvisionedAt: oldDate(5) },      // no tokens, recent provision
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, {}), // no token rows for anyone
    );
    expect(report.swept_devices.map(d => d.deviceId)).toEqual(['laptop']);
    expect(r.deletedClients).toEqual(['client-a']);
  });

  test('a stale device (token issued > staleDays ago) is deleted, key removed, and retired — reported in swept_devices', async () => {
    const r = recorder();
    r.pubPresence.add('alice1@laptop');
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300) },
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, { 'client-a': oldDate(120) }),
    );
    expect(report.swept_devices).toHaveLength(1);
    expect(report.swept_devices[0]).toMatchObject({ slug: 'alice1', deviceId: 'laptop', clientId: 'client-a' });
    expect(report.swept_devices[0].ageDays).toBeGreaterThanOrEqual(120);
    expect(r.deletedClients).toEqual(['client-a']);
    expect(r.retired).toEqual([{ slug: 'alice1', deviceId: 'laptop' }]);
  });

  // ── durable last_active_at signal (cowork M4 final-fix-wave I1) ───────────

  test('last_active_at newer than the stale token history keeps a device untouched', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      // Token history says "stale" (issued 200d ago), but last_active_at was
      // bumped 5 days ago (e.g. token history got wiped by a serve-http
      // restart's sweepExpiredTokens() call, but the durable column survived).
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300), lastActiveAt: oldDate(5) },
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, { 'client-a': oldDate(200) }),
    );
    expect(report.swept_devices).toEqual([]);
    expect(r.deletedClients).toEqual([]);
  });

  test('a stale last_active_at does not save a device whose token history is fresher', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300), lastActiveAt: oldDate(200) },
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, { 'client-a': oldDate(5) }), // fresh token wins
    );
    expect(report.swept_devices).toEqual([]);
  });

  test('last_active_at older than staleDays, with no token history and an old provision date, is swept', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300), lastActiveAt: oldDate(150) },
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, {}),
    );
    expect(report.swept_devices.map(d => d.deviceId)).toEqual(['laptop']);
  });

  test('a device with no last_active_at at all (undefined) falls back to token/provisioned-at as before', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(5) }, // lastActiveAt omitted
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, {}),
    );
    expect(report.swept_devices).toEqual([]); // recent lastProvisionedAt keeps it alive
  });

  test('a device exactly at the threshold boundary is NOT swept (>= staleDays only, not ==)', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(90) },
    ];
    // 90 days exactly: ageMs === thresholdMs, not strictly over.
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, { 'client-a': oldDate(90) }),
    );
    expect(report.swept_devices).toEqual([]);
  });

  test('per-device fail-open: one device erroring does not block others, and is reported in errors', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300) },
      { slug: 'bob2', deviceId: 'phone', clientId: 'client-b', lastProvisionedAt: oldDate(300) },
    ];
    const deps: DeviceSweepDeps = {
      ...baseDeps(r, active, {}),
      deleteClientAndTokens: async (clientId) => {
        if (clientId === 'client-a') throw new Error('boom');
        r.deletedClients.push(clientId);
      },
    };
    const report = await sweepStaleDevicesCore({ staleDays: STALE_DAYS }, deps);
    expect(report.swept_devices.map(d => d.deviceId)).toEqual(['phone']);
    expect(report.errors).toEqual([{ slug: 'alice1', deviceId: 'laptop', error: 'boom' }]);
    expect(r.deletedClients).toEqual(['client-b']); // laptop's failure didn't block phone
  });

  test('a failure reading token history for one device is also fail-open', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300) },
      { slug: 'bob2', deviceId: 'phone', clientId: 'client-b', lastProvisionedAt: oldDate(300) },
    ];
    const deps: DeviceSweepDeps = {
      ...baseDeps(r, active, {}),
      lastTokenIssuedAt: async (clientId) => {
        if (clientId === 'client-a') throw new Error('db down');
        return null;
      },
    };
    const report = await sweepStaleDevicesCore({ staleDays: STALE_DAYS }, deps);
    expect(report.swept_devices.map(d => d.deviceId)).toEqual(['phone']);
    expect(report.errors).toEqual([{ slug: 'alice1', deviceId: 'laptop', error: 'db down' }]);
  });

  // ── anti-race re-read (code review: Important finding) ────────────────────

  test('a device concurrently re-provisioned (new client_id) since the snapshot was taken is SKIPPED, not cleaned', async () => {
    const r = recorder();
    r.pubPresence.add('alice1@laptop'); // the NEW pub, written by the concurrent re-provision
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-OLD', lastProvisionedAt: oldDate(300) },
    ];
    const deps: DeviceSweepDeps = {
      ...baseDeps(r, active, { 'client-OLD': oldDate(120) }),
      // Simulates: between listActiveDevices() and this device's cleanup,
      // someone re-provisioned it — the row now points at a different client.
      getCurrentDevice: async () => ({ clientId: 'client-NEW', retiredAt: null }),
    };
    const report = await sweepStaleDevicesCore({ staleDays: STALE_DAYS }, deps);

    expect(report.swept_devices).toEqual([]);
    expect(report.skipped).toEqual([{
      slug: 'alice1', deviceId: 'laptop', reason: expect.stringContaining('client_id changed'),
    }]);
    expect(report.errors).toEqual([]);
    // The new pub must survive — a filename-based rm would otherwise delete
    // the freshly-written key belonging to the NEW client.
    expect(r.pubPresence.has('alice1@laptop')).toBe(true);
    expect(r.deletedClients).toEqual([]);
    expect(r.removedPubs).toEqual([]);
    expect(r.retired).toEqual([]);
  });

  test('a device concurrently retired (e.g. raced with another sweep/revoke run) since the snapshot is SKIPPED', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300) },
    ];
    const deps: DeviceSweepDeps = {
      ...baseDeps(r, active, { 'client-a': oldDate(120) }),
      getCurrentDevice: async () => ({ clientId: 'client-a', retiredAt: oldDate(1) }), // already retired
    };
    const report = await sweepStaleDevicesCore({ staleDays: STALE_DAYS }, deps);

    expect(report.swept_devices).toEqual([]);
    expect(report.skipped).toEqual([{
      slug: 'alice1', deviceId: 'laptop', reason: expect.stringContaining('already retired'),
    }]);
    expect(r.retired).toEqual([]); // retireDevice must NOT be called again (would stomp the real retired_at)
  });

  test('a device whose row vanished entirely since the snapshot is SKIPPED, not treated as an error', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300) },
    ];
    const deps: DeviceSweepDeps = {
      ...baseDeps(r, active, { 'client-a': oldDate(120) }),
      getCurrentDevice: async () => null,
    };
    const report = await sweepStaleDevicesCore({ staleDays: STALE_DAYS }, deps);
    expect(report.swept_devices).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.skipped).toEqual([{
      slug: 'alice1', deviceId: 'laptop', reason: expect.stringContaining('no longer exists'),
    }]);
  });

  test('a device with an UNCHANGED snapshot is still swept normally (guard is not a blanket skip)', async () => {
    const r = recorder();
    r.pubPresence.add('alice1@laptop');
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300) },
    ];
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, active, { 'client-a': oldDate(120) }), // default getCurrentDevice == unchanged
    );
    expect(report.swept_devices).toHaveLength(1);
    expect(report.skipped).toEqual([]);
    expect(r.deletedClients).toEqual(['client-a']);
  });

  test('getCurrentDevice throwing is fail-open: recorded in errors, not skipped, other devices unaffected', async () => {
    const r = recorder();
    const active: SweepableDevice[] = [
      { slug: 'alice1', deviceId: 'laptop', clientId: 'client-a', lastProvisionedAt: oldDate(300) },
      { slug: 'bob2', deviceId: 'phone', clientId: 'client-b', lastProvisionedAt: oldDate(300) },
    ];
    const deps: DeviceSweepDeps = {
      ...baseDeps(r, active, {}),
      getCurrentDevice: async (slug) => {
        if (slug === 'alice1') throw new Error('registry unreachable');
        return { clientId: 'client-b', retiredAt: null };
      },
    };
    const report = await sweepStaleDevicesCore({ staleDays: STALE_DAYS }, deps);
    expect(report.swept_devices.map(d => d.deviceId)).toEqual(['phone']);
    expect(report.skipped).toEqual([]);
    expect(report.errors).toEqual([{ slug: 'alice1', deviceId: 'laptop', error: 'registry unreachable' }]);
  });

  test('legacy_keys: a keydir file matching a known slug in pre-device `<slug>.pub` form is reported, never auto-removed', async () => {
    const r = recorder();
    const report = await sweepStaleDevicesCore(
      { staleDays: STALE_DAYS },
      baseDeps(r, [], {}, ['alice1.pub', 'bob2@laptop.pub', 'unknown9.pub', 'not-a-key.txt'], ['alice1', 'bob2']),
    );
    // alice1.pub: no @, slug "alice1" IS known -> legacy.
    // bob2@laptop.pub: has @, current format -> not legacy (regex excludes it).
    // unknown9.pub: no @, slug "unknown9" NOT known -> not reported (noise, not a governance gap).
    // not-a-key.txt: doesn't even match .pub -> ignored.
    expect(report.legacy_keys).toEqual([{ file: 'alice1.pub', slug: 'alice1' }]);
    // Never deleted — v1 report-only per spec.
    expect(r.removedPubs).toEqual([]);
  });

  test('LEGACY_KEY_RE only matches bare <slug>.pub (no @device suffix)', () => {
    expect(LEGACY_KEY_RE.test('alice1.pub')).toBe(true);
    expect(LEGACY_KEY_RE.test('alice1@laptop.pub')).toBe(false);
    expect(LEGACY_KEY_RE.test('README.md')).toBe(false);
  });
});
