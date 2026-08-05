/**
 * Device sweep + shared cleanup core (cowork M4 Task 3, spec §2 "清扫" +
 * "管理 CLI"). Backs two entry points:
 *
 *   - `gbrain gitolite-sync`'s tail hook (src/commands/gitolite-sync.ts):
 *     periodic cron-driven cleanup of stale devices.
 *   - `gbrain provision revoke <slug>@<device>` (src/commands/provision.ts):
 *     the SAME per-device cleanup, run immediately for one operator-named
 *     device instead of every stale one.
 *
 * Identity model (spec §1): credentials ≠ standing. Cleaning a device's
 * OAuth client + gitolite key is reversible — the device silently
 * re-provisions on its next login/doctor run (401 → auto re-provision).
 * The only real ban is disabling the person's netcowork account (that gates
 * introspection, which gates provisioning itself). `revoke` and sweep both
 * ONLY clear credentials; neither is a ban, and CLI help text says so.
 *
 * Activity signal (spec §2): the client's most recent OAuth token issuance
 * (`oauth_tokens.created_at`, MAX per client_id). A device that has never
 * exchanged a token yet (fresh provision, before first use) falls back to
 * `provision_devices.last_provisioned_at` so it isn't swept on day one.
 *
 * Fail-open (spec §2 + brief): sweep processes every active device
 * independently — one device's DB/git failure is recorded in `errors` and
 * does not block the rest. `gitolite-sync`'s tail hook additionally wraps
 * the WHOLE sweep call so a sweep-level exception never fails the repo
 * convergence it's riding on.
 *
 * T1 携带义务 (legacy keys): pre-M4 (G4-era) `gbrain provision <slug>
 * --pubkey` wrote `keydir/<slug>.pub` (no `@<device>` suffix — the format
 * predates per-device identity). Those files are a governance blind spot:
 * they carry no registry row, so no activity signal exists and sweep cannot
 * safely judge them dead. v1 policy: report only, in `legacy_keys`, when
 * the slug is one the registry actually knows — operators disambiguate
 * (revoke or hand-remove) explicitly.
 */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { ProvisionRegistry } from '../core/provision-registry.ts';
import type { SqlQuery } from '../core/sql-query.ts';

// ── shared per-device cleanup (deps injected — testable without DB/git) ────

export interface DeviceCleanupDeps {
  /** Delete the OAuth client; the DB FK (oauth_tokens.client_id ON DELETE
   *  CASCADE, src/schema.sql:676) purges its tokens/codes for free. */
  deleteClientAndTokens(clientId: string): Promise<void>;
  /** Remove `keydir/<slug>@<deviceId>.pub` from the gitolite-admin repo
   *  (commit + push). `'absent'` when there was nothing to remove — not an
   *  error (e.g. the key was already hand-removed). */
  removeKeydirPub(slug: string, deviceId: string): Promise<'removed' | 'absent'>;
  /** Mark `provision_devices.retired_at` (does not delete the row — audit
   *  trail; a later provision of the same (slug, device) un-retires it). */
  retireDevice(slug: string, deviceId: string): Promise<void>;
}

/** Ordering matters: external side effects (OAuth client, keydir) before the
 *  registry write, mirroring runProvisionCore's spec §2 posture — but here
 *  in reverse (cleanup, not creation): kill the credentials FIRST so a
 *  concurrent request can't authenticate against a client that the registry
 *  already calls retired. */
export async function cleanupDevice(
  device: { slug: string; deviceId: string; clientId: string },
  deps: DeviceCleanupDeps,
): Promise<void> {
  await deps.deleteClientAndTokens(device.clientId);
  await deps.removeKeydirPub(device.slug, device.deviceId);
  await deps.retireDevice(device.slug, device.deviceId);
}

export interface RevokeDeviceRegistryOps {
  getDevice(slug: string, deviceId: string): Promise<{ clientId: string } | null>;
}

/** Core for `gbrain provision revoke <slug>@<device>` — immediate, single-
 *  device version of the exact same cleanup a stale sweep would perform. */
export async function revokeDeviceCore(
  opts: { slug: string; deviceId: string },
  registryOps: RevokeDeviceRegistryOps,
  deps: DeviceCleanupDeps,
): Promise<{ clientId: string }> {
  const device = await registryOps.getDevice(opts.slug, opts.deviceId);
  if (!device) {
    throw new Error(`No device "${opts.deviceId}" found for slug "${opts.slug}" — nothing to revoke.`);
  }
  await cleanupDevice({ slug: opts.slug, deviceId: opts.deviceId, clientId: device.clientId }, deps);
  return { clientId: device.clientId };
}

// ── sweep ────────────────────────────────────────────────────────────────

export interface SweepableDevice {
  slug: string;
  deviceId: string;
  clientId: string;
  /** Fallback activity signal when the client has never issued a token. */
  lastProvisionedAt: Date;
  /**
   * cowork M4 final-fix-wave I1 — durable activity signal, bumped by
   * `GBrainOAuthProvider.exchangeClientCredentials` on every successful
   * token exchange (`provision_devices.last_active_at`, v127 migration).
   * Survives a server restart, unlike `oauth_tokens` rows (which
   * `sweepExpiredTokens()` physically deletes on every serve-http startup —
   * without this durable column, a restart right before a device's token
   * expired would erase its ONLY activity signal and misclassify a
   * genuinely-active device as stale). `null`/`undefined` when the device
   * has never exchanged a token since the column was introduced.
   */
  lastActiveAt?: Date | null;
}

export interface DeviceSweepDeps extends DeviceCleanupDeps {
  /** Every non-retired device, fleet-wide. */
  listActiveDevices(): Promise<SweepableDevice[]>;
  /** Most recent `oauth_tokens.created_at` for this client, or null if the
   *  client has never had a token issued. */
  lastTokenIssuedAt(clientId: string): Promise<Date | null>;
  /** Every `*.pub` filename directly under gitolite-admin's `keydir/`. */
  listKeydirFiles(): Promise<string[]>;
  /** Every slug the provision registry knows about (any device state). */
  listKnownSlugs(): Promise<string[]>;
  /**
   * Re-read the CURRENT `provision_devices` row for (slug, deviceId), right
   * before cleanup runs — the anti-race guard (see `sweepStaleDevicesCore`).
   * `null` when the row no longer exists at all.
   */
  getCurrentDevice(slug: string, deviceId: string): Promise<{ clientId: string; retiredAt: Date | null } | null>;
  /** Injectable clock for deterministic tests; defaults to `new Date()`. */
  now?: () => Date;
}

export interface SweptDevice {
  slug: string;
  deviceId: string;
  clientId: string;
  /** ISO timestamp of the activity signal that triggered the sweep. */
  lastActiveAt: string;
  ageDays: number;
}

export interface LegacyKeyEntry {
  file: string;
  slug: string;
}

export interface SkippedDevice {
  slug: string;
  deviceId: string;
  /** Human-readable reason the snapshot no longer matched at cleanup time. */
  reason: string;
}

export interface DeviceSweepReport {
  swept_devices: SweptDevice[];
  legacy_keys: LegacyKeyEntry[];
  errors: Array<{ slug: string; deviceId: string; error: string }>;
  /**
   * Devices whose `listActiveDevices()` snapshot went stale between being
   * read and being cleaned up (concurrent re-provision changed the
   * client_id, or a concurrent sweep/revoke already retired the row) — see
   * `sweepStaleDevicesCore`'s anti-race re-read. Treated as "activity
   * changed, don't clean this round," not an error.
   */
  skipped: SkippedDevice[];
}

/** Matches `<slug>.pub` with no `@<device>` suffix — the pre-M4 (G4-era)
 *  keydir format. Deliberately does NOT match `<slug>@<device>.pub`. */
export const LEGACY_KEY_RE = /^([a-z0-9]{1,6})\.pub$/;

/** Latest of the given dates, ignoring null/undefined entries. `dates[0]`
 *  (`lastProvisionedAt`) is always a real Date in practice, so callers can
 *  treat the result as non-null. */
function maxDate(...dates: Array<Date | null | undefined>): Date {
  let max: Date | null = null;
  for (const d of dates) {
    if (d && (!max || d.getTime() > max.getTime())) max = d;
  }
  // Non-null assertion is safe here: sweepStaleDevicesCore always passes
  // device.lastProvisionedAt, a real Date, as one of the arguments.
  return max as Date;
}

export async function sweepStaleDevicesCore(
  opts: { staleDays: number },
  deps: DeviceSweepDeps,
): Promise<DeviceSweepReport> {
  const now = (deps.now ?? (() => new Date()))();
  const thresholdMs = opts.staleDays * 24 * 3600 * 1000;
  const active = await deps.listActiveDevices();

  const swept: SweptDevice[] = [];
  const errors: DeviceSweepReport['errors'] = [];
  const skipped: SkippedDevice[] = [];

  for (const device of active) {
    let lastActive: Date;
    try {
      const lastIssued = await deps.lastTokenIssuedAt(device.clientId);
      // I1 fix: activity is the MAX of three signals, not "token wins,
      // provisioned-at as sole fallback" — `oauth_tokens` rows themselves
      // get physically deleted by `sweepExpiredTokens()` on every serve-http
      // restart (see that function's doc comment), so a restart shortly
      // before a long-lived device's token expired would otherwise erase
      // its only activity signal and misclassify it as stale. The durable
      // `last_active_at` column (bumped on every token exchange, survives
      // restarts) is the primary signal now; the token-table read stays as
      // a supplementary signal (covers exchanges that happened before this
      // column existed / before a fresh device's first bump lands).
      lastActive = maxDate(lastIssued, device.lastProvisionedAt, device.lastActiveAt ?? null);
    } catch (e) {
      errors.push({ slug: device.slug, deviceId: device.deviceId, error: e instanceof Error ? e.message : String(e) });
      continue;
    }

    const ageMs = now.getTime() - lastActive.getTime();
    if (ageMs <= thresholdMs) continue; // "超" staleDays (spec §2) = strictly over, not >=

    // Anti-race re-read (code review finding, Important): `active` is a
    // snapshot taken once at the top of this function. Between that read
    // and this device's cleanup, the SAME device may have been concurrently
    // re-provisioned (new client_id, new keydir pub content under the SAME
    // filename) or already retired (a concurrent sweep/revoke run). Acting
    // on the stale snapshot would delete the NEW client (wrong one),
    // overwrite the freshly-written pub file (`removeKeydirPub` matches by
    // filename, not content), and stomp a `retired_at` that was already
    // correctly set/cleared. Re-reading the CURRENT row right before
    // cleanup and bailing on any mismatch turns that into a safe no-op:
    // worst case this device is picked up again next run.
    let current: { clientId: string; retiredAt: Date | null } | null;
    try {
      current = await deps.getCurrentDevice(device.slug, device.deviceId);
    } catch (e) {
      errors.push({ slug: device.slug, deviceId: device.deviceId, error: e instanceof Error ? e.message : String(e) });
      continue;
    }
    if (!current) {
      skipped.push({
        slug: device.slug, deviceId: device.deviceId,
        reason: 'device row no longer exists (concurrently removed) — skipped this round',
      });
      continue;
    }
    if (current.retiredAt !== null) {
      skipped.push({
        slug: device.slug, deviceId: device.deviceId,
        reason: 'device already retired since the snapshot was taken (concurrent sweep/revoke) — skipped this round',
      });
      continue;
    }
    if (current.clientId !== device.clientId) {
      skipped.push({
        slug: device.slug, deviceId: device.deviceId,
        reason: `client_id changed since the snapshot was taken (concurrent re-provision: was "${device.clientId}", now "${current.clientId}") — skipped this round`,
      });
      continue;
    }

    try {
      await cleanupDevice(device, deps);
      swept.push({
        slug: device.slug,
        deviceId: device.deviceId,
        clientId: device.clientId,
        lastActiveAt: lastActive.toISOString(),
        ageDays: Math.floor(ageMs / (24 * 3600 * 1000)),
      });
    } catch (e) {
      errors.push({ slug: device.slug, deviceId: device.deviceId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const knownSlugs = new Set(await deps.listKnownSlugs());
  const legacyKeys: LegacyKeyEntry[] = [];
  for (const file of await deps.listKeydirFiles()) {
    const m = LEGACY_KEY_RE.exec(file);
    if (!m) continue;
    if (knownSlugs.has(m[1])) legacyKeys.push({ file, slug: m[1] });
  }

  return { swept_devices: swept, legacy_keys: legacyKeys, errors, skipped };
}

// ── real wiring (git + SQL) ─────────────────────────────────────────────────

function git(cwd: string | null, args: string[], extraEnv?: Record<string, string>) {
  const r = spawnSync('git', args, {
    cwd: cwd ?? undefined,
    encoding: 'utf-8',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  return {
    code: r.status ?? -1,
    out: (r.stdout ?? '').trim(),
    err: (r.stderr ?? '').trim() || (r.error ? String(r.error) : ''),
  };
}

function must(r: { code: number; err: string }, what: string): void {
  if (r.code !== 0) throw new Error(`${what} failed: ${r.err}`);
}

/** Clone (first run) or fast-forward pull (subsequent runs) the
 *  gitolite-admin working copy at `workDir`. Same shape as
 *  runProvisionCore's step ① in src/commands/provision.ts — kept separate
 *  here since sweep's admin-repo access is otherwise independent of the
 *  provision flow. */
export function ensureAdminRepoReady(adminUrl: string, workDir: string, gitEnv?: Record<string, string>): void {
  if (!existsSync(join(workDir, '.git'))) {
    mkdirSync(dirname(workDir), { recursive: true });
    must(git(null, ['clone', adminUrl, workDir], gitEnv), 'gitolite-admin clone');
  } else {
    must(git(workDir, ['pull', '--ff-only'], gitEnv), 'gitolite-admin pull');
  }
}

function realRemoveKeydirPub(
  workDir: string,
  gitEnv: Record<string, string> | undefined,
  slug: string,
  deviceId: string,
): 'removed' | 'absent' {
  const rel = join('keydir', `${slug}@${deviceId}.pub`);
  if (!existsSync(join(workDir, rel))) return 'absent';
  must(git(workDir, ['rm', '--quiet', rel], gitEnv), 'git rm');
  must(git(workDir, [
    '-c', 'user.email=gbrain@localhost', '-c', 'user.name=gbrain-device-sweep',
    'commit', '-m', `device-sweep: remove key for ${slug}@${deviceId}`,
  ], gitEnv), 'git commit');
  must(git(workDir, ['push', 'origin', 'HEAD'], gitEnv), 'git push');
  return 'removed';
}

function realListKeydirFiles(workDir: string): string[] {
  const dir = join(workDir, 'keydir');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.pub'));
}

export interface RealDeviceOpsConfig {
  sql: SqlQuery;
  workDir: string;
  gitEnv?: Record<string, string>;
}

/** Real `DeviceCleanupDeps` — used by both the sweep tail-hook and
 *  `provision revoke`. Callers MUST call `ensureAdminRepoReady` first (once
 *  per run) so `removeKeydirPub` can assume the working copy is current. */
export function buildRealDeviceCleanupDeps(cfg: RealDeviceOpsConfig): DeviceCleanupDeps {
  const registry = new ProvisionRegistry({ sql: cfg.sql });
  return {
    deleteClientAndTokens: async (clientId) => {
      await cfg.sql`DELETE FROM oauth_clients WHERE client_id = ${clientId}`;
    },
    removeKeydirPub: async (slug, deviceId) => realRemoveKeydirPub(cfg.workDir, cfg.gitEnv, slug, deviceId),
    retireDevice: async (slug, deviceId) => { await registry.retireDevice(slug, deviceId); },
  };
}

/** Real end-to-end sweep run: ensures the admin repo is cloned/pulled, then
 *  runs `sweepStaleDevicesCore` against live Postgres/PGLite + git. Called
 *  from `gitolite-sync`'s tail hook (env-driven; see that file for the
 *  `GBRAIN_DEVICE_STALE_DAYS` / `GBRAIN_GITOLITE_ADMIN_*` resolution). */
export async function runDeviceSweepReal(
  cfg: RealDeviceOpsConfig & { staleDays: number; adminUrl: string },
): Promise<DeviceSweepReport> {
  ensureAdminRepoReady(cfg.adminUrl, cfg.workDir, cfg.gitEnv);
  const registry = new ProvisionRegistry({ sql: cfg.sql });
  const cleanupDeps = buildRealDeviceCleanupDeps(cfg);
  const deps: DeviceSweepDeps = {
    ...cleanupDeps,
    listActiveDevices: async () => {
      const rows = await registry.listAllActiveDevices();
      return rows.map(r => ({
        slug: r.slug, deviceId: r.deviceId, clientId: r.clientId,
        lastProvisionedAt: r.lastProvisionedAt, lastActiveAt: r.lastActiveAt,
      }));
    },
    lastTokenIssuedAt: async (clientId) => {
      const rows = await cfg.sql`SELECT MAX(created_at) AS m FROM oauth_tokens WHERE client_id = ${clientId}`;
      const v = rows[0]?.m as string | Date | null | undefined;
      return v ? new Date(v as string) : null;
    },
    listKeydirFiles: async () => realListKeydirFiles(cfg.workDir),
    listKnownSlugs: async () => registry.listAllSlugs(),
    getCurrentDevice: async (slug, deviceId) => {
      const d = await registry.getDeviceBySlug(slug, deviceId);
      return d ? { clientId: d.clientId, retiredAt: d.retiredAt } : null;
    },
  };
  return sweepStaleDevicesCore({ staleDays: cfg.staleDays }, deps);
}
