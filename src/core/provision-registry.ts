/**
 * Provision registry (cowork M4) — device-dimension identity backing
 * `gbrain provision` (CLI) and `POST /api/provision` (HTTP, M4a).
 *
 * Two tables (spec §1, `docs/superpowers/specs/2026-08-05-m4-provisioning-design.md`
 * in the cowork repo):
 *   - `provision_users(netcowork_user_id PK, slug UNIQUE, username, created_at)`
 *     — netcowork login is the trust root; a netcowork identity gets exactly
 *     one slug, derived once and never changed.
 *   - `provision_devices(user_id, device_id, client_id, pubkey_fp,
 *     device_name, last_provisioned_at, retired_at NULL)` — one row per
 *     (user, device) so each device's OAuth client + gitolite keydir entry
 *     rotates/revokes independently of the others.
 *
 * Backed by raw SQL via the same `SqlQuery` seam as `GBrainOAuthProvider`
 * (src/core/oauth-provider.ts) — this is infrastructure/identity state, not
 * brain content, so it bypasses BrainEngine entirely.
 */
import { randomUUID } from 'node:crypto';
import type { SqlQuery } from './sql-query.ts';

export interface ProvisionRegistryDeps {
  sql: SqlQuery;
}

export interface ProvisionedDevice {
  userId: string;
  deviceId: string;
  clientId: string;
  pubkeyFp: string;
  deviceName: string | null;
  lastProvisionedAt: Date;
  retiredAt: Date | null;
  /**
   * cowork M4 final-fix-wave I1 — most recent `client_credentials` token
   * exchange for this device's client, bumped by
   * `GBrainOAuthProvider.exchangeClientCredentials` (fail-open: a bump
   * failure never blocks token issuance). `null` until the device's first
   * successful token exchange after the v127 migration lands. Device sweep's
   * activity signal is `MAX(last_active_at, last_provisioned_at, oauth_tokens
   * MAX(created_at))` — this durable column is what survives a server
   * restart between exchanges (oauth_tokens rows themselves get swept on
   * expiry by `sweepExpiredTokens`, see serve-http.ts's startup call).
   */
  lastActiveAt: Date | null;
}

export interface UpsertDeviceInfo {
  clientId: string;
  pubkeyFp: string;
  deviceName?: string;
}

/**
 * Postgres SQLSTATE 23505 = unique_violation. Both postgres.js and PGLite
 * surface this on `.code` (same convention `isUndefinedColumnError` in
 * utils.ts relies on for 42703, and the existing `e.code === '23505'` catch
 * in src/commands/auth.ts's `create()`).
 */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

/**
 * Normalize a username into a lowercase `[a-z0-9]`-only slug base, truncated
 * to `length`. Falls back to `'user'` (truncated to `length`) when the
 * username has zero surviving characters (e.g. all-emoji/CJK-only names) so
 * every candidate stays inside the `^[a-z0-9]{1,6}$` slug budget shared with
 * `USER_SLUG_RE` in src/commands/provision.ts.
 */
function normalizeBase(username: string, length: number): string {
  const stripped = username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, length);
  return stripped.length > 0 ? stripped : 'user'.slice(0, length);
}

/**
 * Deterministic slug candidate order (spec §1):
 *   1. normalized username, truncated to 6
 *   2. normalized username truncated to 5 + serial digit 2..9 (8 candidates)
 *   3. normalized username truncated to 4 + two-digit serial 10..99 (90 candidates)
 * Same netcowork_user_id always re-derives the same sequence, but resolveSlug
 * never re-derives past the first successful INSERT — the registry row is
 * the source of truth from then on.
 */
function* slugCandidates(username: string): Generator<string> {
  yield normalizeBase(username, 6);
  const base5 = normalizeBase(username, 5);
  for (let n = 2; n <= 9; n++) yield `${base5}${n}`;
  const base4 = normalizeBase(username, 4);
  for (let n = 10; n <= 99; n++) yield `${base4}${n}`;
}

function rowToDevice(row: Record<string, unknown>): ProvisionedDevice {
  return {
    userId: row.user_id as string,
    deviceId: row.device_id as string,
    clientId: row.client_id as string,
    pubkeyFp: row.pubkey_fp as string,
    deviceName: (row.device_name as string | null | undefined) ?? null,
    lastProvisionedAt: new Date(row.last_provisioned_at as string),
    retiredAt: row.retired_at ? new Date(row.retired_at as string) : null,
    lastActiveAt: row.last_active_at ? new Date(row.last_active_at as string) : null,
  };
}

export class ProvisionRegistry {
  private sql: SqlQuery;

  constructor(deps: ProvisionRegistryDeps) {
    this.sql = deps.sql;
  }

  /**
   * Resolve (creating if absent) the stable slug for a netcowork identity.
   * Existence check first (cheap read, the overwhelmingly common path after
   * the first provision); derivation only runs on true first-contact.
   *
   * Collision resolution is delegated to the database's UNIQUE(slug)
   * constraint — never an in-app existence pre-check — so concurrent
   * `resolveSlug` calls for DIFFERENT users can't race each other onto the
   * same slug. A concurrent call for the SAME user is handled by re-reading
   * after a unique-violation on `netcowork_user_id`.
   */
  async resolveSlug(netcoworkUserId: string, username: string): Promise<string> {
    const existing = await this.sql`
      SELECT slug FROM provision_users WHERE netcowork_user_id = ${netcoworkUserId} AND cowork_id IS NULL
    `;
    if (existing.length > 0) return existing[0].slug as string;

    let attempts = 0;
    for (const candidate of slugCandidates(username)) {
      attempts++;
      try {
        await this.sql`
          INSERT INTO provision_users (netcowork_user_id, slug, username)
          VALUES (${netcoworkUserId}, ${candidate}, ${username})
        `;
        return candidate;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // Either (a) another concurrent call already inserted THIS user's
        // row, or (b) `candidate` collided with a DIFFERENT user's slug.
        // Re-read by netcowork_user_id to distinguish: (a) returns a row,
        // (b) doesn't — fall through to the next candidate.
        const raced = await this.sql`
          SELECT slug FROM provision_users WHERE netcowork_user_id = ${netcoworkUserId} AND cowork_id IS NULL
        `;
        if (raced.length > 0) return raced[0].slug as string;
      }
    }
    throw new Error(
      `resolveSlug: exhausted ${attempts} slug candidates derived from username "${username}" ` +
      `(netcowork_user_id=${netcoworkUserId}); the slug namespace under this base is full`,
    );
  }

  async recordClientActivity(clientId: string): Promise<void> {
    await this.sql`UPDATE provision_devices SET last_active_at = now() WHERE client_id = ${clientId}`;
  }

  /** Grant the newly discovered source to live devices of this exact Cowork binding. */
  async grantWorkspaceRead(id: string): Promise<void> {
    const match = /^ws-([a-z0-9]+)-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.exec(id);
    if (!match || id.length > 32) throw new Error('invalid workspace source');
    const slug = match[1];
    await this.sql`UPDATE oauth_clients c SET federated_read = array_append(c.federated_read, ${id}::text)
      WHERE c.source_id = ${'cap-' + slug} AND c.deleted_at IS NULL AND NOT (${id} = ANY(c.federated_read))
        AND EXISTS (SELECT 1 FROM provision_devices d JOIN provision_users u
          ON u.netcowork_user_id = d.user_id WHERE d.client_id = c.client_id
          AND u.slug = ${slug} AND u.cowork_id IS NOT NULL AND d.retired_at IS NULL)`;
  }

  async indexedWorkspace(userId: string, coworkId: string, wsid: string): Promise<string | null> {
    const rows = await this.sql`
      SELECT s.last_commit FROM provision_users u JOIN sources s
        ON s.id = 'ws-' || u.slug || '-' || ${wsid}::text
      WHERE u.business_user_id = ${userId} AND u.cowork_id = ${coworkId}
    `;
    return (rows[0]?.last_commit as string | null) ?? null;
  }

  /** Resolve the unique business identity shared by desktop and cloud devices. */
  async resolveCoworkSlug(userId: string, coworkId: string, username: string): Promise<string> {
    const lookup = () => this.sql`
      SELECT slug FROM provision_users WHERE business_user_id = ${userId} AND cowork_id = ${coworkId}
    `;
    const existing = await lookup();
    if (existing.length) return String(existing[0].slug);
    for (let attempt = 0; attempt < 64; attempt++) {
      const nonce = randomUUID();
      const slug = nonce.replaceAll('-', '').slice(0, 6);
      const added = await this.sql`
        INSERT INTO provision_users (netcowork_user_id, slug, username, business_user_id, cowork_id)
        VALUES (${'scoped:' + nonce}, ${slug}, ${username}, ${userId}, ${coworkId})
        ON CONFLICT DO NOTHING RETURNING slug
      `;
      if (added.length) return slug;
      const raced = await lookup();
      if (raced.length) return String(raced[0].slug);
    }
    throw new Error('Could not allocate cowork slug');
  }

  /**
   * Insert or refresh a device row. Overwrites `client_id`/`pubkey_fp`/
   * `device_name`, bumps `last_provisioned_at`, and clears `retired_at`
   * (a swept-then-returning device un-retires on next provision — same
   * "reappear → reopen" semantics as M4a's device sweep).
   *
   * Callers MUST complete external side effects (keydir write, OAuth client
   * register/rotate) BEFORE calling this — the registry write is the LAST
   * step of the idempotent provision sequence (spec §2).
   */
  async upsertDevice(
    userId: string,
    deviceId: string,
    info: UpsertDeviceInfo,
  ): Promise<{ created: boolean }> {
    const rows = await this.sql`
      INSERT INTO provision_devices (user_id, device_id, client_id, pubkey_fp, device_name, last_provisioned_at, retired_at)
      VALUES (${userId}, ${deviceId}, ${info.clientId}, ${info.pubkeyFp}, ${info.deviceName ?? null}, now(), NULL)
      ON CONFLICT (user_id, device_id) DO UPDATE
        SET client_id = EXCLUDED.client_id,
            pubkey_fp = EXCLUDED.pubkey_fp,
            device_name = EXCLUDED.device_name,
            last_provisioned_at = now(),
            retired_at = NULL
      RETURNING (xmax = 0) AS created
    `;
    return { created: Boolean(rows[0]?.created) };
  }

  /**
   * Same as `upsertDevice`, but resolves the `provision_devices.user_id` FK
   * target (`provision_users.netcowork_user_id`) from a USER SLUG instead of
   * requiring the caller to already have the opaque netcowork_user_id on
   * hand — the shape every real `runProvisionCore` production wiring
   * (`ProvisionRegistryOps.recordDevice` in provision.ts / serve-http.ts)
   * actually has, mirroring `getDeviceBySlug`'s rationale.
   *
   * Bug this fixes (found while writing the C1 real-fixture regression test,
   * cowork M4 final-fix-wave): the production `recordDevice` callbacks used
   * to call `upsertDevice(slug, deviceId, info)` directly — passing the
   * SLUG as `userId`. `provision_devices.user_id` FK-references
   * `provision_users.netcowork_user_id`, which is NEVER equal to the slug
   * (the HTTP endpoint's real netcowork user id is an opaque external id;
   * even the CLI's self-mapped identity is `cli:<slug>`, not bare `<slug>` —
   * see `netcowork_user_id` prefix rationale in provision.ts). Every real
   * (non-test-stub) provision therefore 23503'd on its FINAL step (spec §2:
   * registry write after all side effects already succeeded — landing keydir
   * commit+push and a live OAuth client with no registry row to show for it).
   * No prior test caught this because every registryOps test stubs
   * recordDevice with an in-memory array (provision.test.ts /
   * provision-endpoint.test.ts) rather than routing through real
   * `ProvisionRegistry` + real FK-enforcing PGLite/Postgres.
   */
  async upsertDeviceBySlug(
    slug: string,
    deviceId: string,
    info: UpsertDeviceInfo,
  ): Promise<{ created: boolean }> {
    const rows = await this.sql`
      INSERT INTO provision_devices (user_id, device_id, client_id, pubkey_fp, device_name, last_provisioned_at, retired_at)
      SELECT netcowork_user_id, ${deviceId}, ${info.clientId}, ${info.pubkeyFp}, ${info.deviceName ?? null}, now(), NULL
      FROM provision_users WHERE slug = ${slug}
      ON CONFLICT (user_id, device_id) DO UPDATE
        SET client_id = EXCLUDED.client_id,
            pubkey_fp = EXCLUDED.pubkey_fp,
            device_name = EXCLUDED.device_name,
            last_provisioned_at = now(),
            retired_at = NULL
      RETURNING (xmax = 0) AS created
    `;
    if (rows.length === 0) {
      throw new Error(`upsertDeviceBySlug: no provision_users row for slug "${slug}" — resolveSlug/CLI self-seed must run before recordDevice`);
    }
    return { created: Boolean(rows[0]?.created) };
  }

  /** Read a single (user, device) row, or null if it has never been provisioned. */
  async getDevice(userId: string, deviceId: string): Promise<ProvisionedDevice | null> {
    const rows = await this.sql`
      SELECT user_id, device_id, client_id, pubkey_fp, device_name, last_provisioned_at, retired_at, last_active_at
      FROM provision_devices
      WHERE user_id = ${userId} AND device_id = ${deviceId}
    `;
    return rows.length > 0 ? rowToDevice(rows[0]) : null;
  }

  /**
   * Read a single (slug, device) row by USER SLUG — the lookup shape every
   * provision-flow caller actually has on hand (`runProvisionCore`'s
   * `ProvisionRegistryOps.getDevice`, `POST /api/provision`, `gbrain
   * provision revoke`). Distinct from `getDevice(userId, deviceId)` above,
   * which filters on the opaque `netcowork_user_id` — passing a slug there
   * silently returns null forever (slug !== netcowork_user_id in general).
   * Joins through `provision_users` the same way `retireDevice` does.
   */
  async getDeviceBySlug(slug: string, deviceId: string): Promise<ProvisionedDevice | null> {
    const rows = await this.sql`
      SELECT d.user_id, d.device_id, d.client_id, d.pubkey_fp, d.device_name, d.last_provisioned_at, d.retired_at, d.last_active_at
      FROM provision_devices d
      JOIN provision_users u ON u.netcowork_user_id = d.user_id
      WHERE u.slug = ${slug} AND d.device_id = ${deviceId}
    `;
    return rows.length > 0 ? rowToDevice(rows[0]) : null;
  }

  /**
   * Same lookup as `getDeviceBySlug`, but a retired row is treated as "not
   * provisioned" (returns null) — the active-only view `runProvisionCore`'s
   * production wiring needs (cowork M4 final-review C1 fix). A device that
   * was swept/revoked (retired_at set, its OAuth client already deleted)
   * must be treated as brand new on the next provision, not as "device
   * rerun" — the rerun branch would `rescope`/`rotate` a client_id that no
   * longer exists and 500. Going through the register branch instead lands
   * a fresh client, and `upsertDevice`'s `ON CONFLICT DO UPDATE` naturally
   * clears `retired_at` once that branch calls it (spec §2 "删后同通道重开通").
   *
   * Callers that must still SEE retired rows (device sweep's anti-race
   * re-read in `getCurrentDevice`, `provision revoke`'s existence check —
   * revoking an already-retired device should stay a harmless no-op, not
   * silently look unprovisioned) keep using `getDeviceBySlug` directly.
   */
  async getActiveDeviceBySlug(slug: string, deviceId: string): Promise<ProvisionedDevice | null> {
    const device = await this.getDeviceBySlug(slug, deviceId);
    return device && device.retiredAt === null ? device : null;
  }

  /** All devices (active + retired) for a slug, ordered by device_id. */
  async listDevices(slug: string): Promise<ProvisionedDevice[]> {
    const rows = await this.sql`
      SELECT d.user_id, d.device_id, d.client_id, d.pubkey_fp, d.device_name, d.last_provisioned_at, d.retired_at, d.last_active_at
      FROM provision_devices d
      JOIN provision_users u ON u.netcowork_user_id = d.user_id
      WHERE u.slug = ${slug}
      ORDER BY d.device_id
    `;
    return rows.map(rowToDevice);
  }

  /**
   * Mark a device retired (does NOT delete the row — history stays for
   * audit; a later `upsertDevice` for the same (user, device) un-retires
   * it). Throws if the slug or device doesn't resolve to a row, so admin
   * CLI callers (`gbrain provision revoke <slug>@<device>`) get a clear
   * "not found" instead of a silent no-op.
   */
  async retireDevice(slug: string, deviceId: string): Promise<void> {
    const rows = await this.sql`
      UPDATE provision_devices AS d
      SET retired_at = now()
      FROM provision_users AS u
      WHERE u.netcowork_user_id = d.user_id
        AND u.slug = ${slug}
        AND d.device_id = ${deviceId}
      RETURNING d.device_id
    `;
    if (rows.length === 0) {
      throw new Error(`No device "${deviceId}" found for slug "${slug}"`);
    }
  }

  /**
   * cowork M4 (Task 3) — every non-retired device across ALL users, with its
   * slug attached. Backs `gitolite-sync`'s device sweep (needs the full
   * fleet, not one slug's devices like `listDevices`) — see
   * src/commands/device-sweep.ts.
   */
  async listAllActiveDevices(): Promise<Array<ProvisionedDevice & { slug: string }>> {
    const rows = await this.sql`
      SELECT u.slug, d.user_id, d.device_id, d.client_id, d.pubkey_fp, d.device_name, d.last_provisioned_at, d.retired_at, d.last_active_at
      FROM provision_devices d
      JOIN provision_users u ON u.netcowork_user_id = d.user_id
      WHERE d.retired_at IS NULL
      ORDER BY u.slug, d.device_id
    `;
    return rows.map(r => ({ slug: r.slug as string, ...rowToDevice(r) }));
  }
}
