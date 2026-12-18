// cowork M4 Task 1: provision registry — netcowork-user-id → slug derivation
// (spec §1) + per-device rows (spec §1/§2 upsert semantics). In-memory PGLite,
// same harness shape as test/oauth.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { ProvisionRegistry } from '../src/core/provision-registry.ts';
import { PGLITE_SCHEMA_SQL } from '../src/core/pglite-schema.ts';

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
  await db.exec('DELETE FROM provision_devices; DELETE FROM provision_users;');
});

describe('resolveSlug', () => {
  test('first call derives a slug and persists the row', async () => {
    const slug = await registry.resolveSlug('nc-1', 'Alice Example');
    expect(slug).toBe('alicee'); // lowercased, non-[a-z0-9] stripped, truncated to 6
    const rows = await sql`SELECT slug, username FROM provision_users WHERE netcowork_user_id = ${'nc-1'}`;
    expect(rows).toEqual([{ slug: 'alicee', username: 'Alice Example' }]);
  });

  test('same netcowork_user_id returns the SAME slug on repeat calls (never re-derives)', async () => {
    const first = await registry.resolveSlug('nc-1', 'alice');
    const second = await registry.resolveSlug('nc-1', 'alice');
    expect(second).toBe(first);
    // Even if username changes, the row (and slug) is untouched.
    const third = await registry.resolveSlug('nc-1', 'totally-different-name');
    expect(third).toBe(first);
  });

  test('collision on 6-char base falls back to 5-char + digit 2..9', async () => {
    const first = await registry.resolveSlug('nc-1', 'alice');   // -> "alice"
    const second = await registry.resolveSlug('nc-2', 'alice');  // collides -> "alice" truncates to 5 "alice" (already 5) + "2"
    expect(first).toBe('alice');
    expect(second).toBe('alice2');
  });

  test('exhausting the 5-char+digit band falls back to 4-char + two-digit', async () => {
    // Seed the registry so 'alice' (6) and 'alice2'..'alice9' (5+digit) are
    // all taken; the 9th distinct netcowork user must fall to 4-char+2digit.
    await registry.resolveSlug('base', 'alice'); // 'alice'
    for (let n = 2; n <= 9; n++) {
      await registry.resolveSlug(`u${n}`, 'alice'); // 'alice2'..'alice9'
    }
    const overflow = await registry.resolveSlug('overflow', 'alice');
    expect(overflow).toBe('alic10'); // 4-char base "alic" + first free two-digit "10"
  });

  test('username with no [a-z0-9] chars falls back to a safe base', async () => {
    const slug = await registry.resolveSlug('nc-emoji', '!!!###');
    expect(slug).toMatch(/^[a-z0-9]{1,6}$/);
  });

  test('a CLI-self-mapped identity (netcowork_user_id = "cli:<slug>", per src/commands/provision.ts) does not collide when a real netcowork user later resolves the same username', async () => {
    // Simulate the G4 CLI wiring's self-map insert verbatim: it upserts
    // provision_users directly with netcowork_user_id = `cli:<slug>` and
    // slug = username = the operator-supplied slug — NOT via resolveSlug.
    await sql`
      INSERT INTO provision_users (netcowork_user_id, slug, username)
      VALUES (${'cli:alice1'}, ${'alice1'}, ${'alice1'})
    `;

    // A real netcowork user with the SAME username now resolves through the
    // actual derivation path. It must NOT be silently treated as the CLI
    // row (different netcowork_user_id → resolveSlug's existence check
    // misses, falls into the derivation loop) and must NOT collide onto the
    // already-taken 'alice1' slug — the UNIQUE(slug) constraint forces the
    // standard 5-char+digit fallback.
    const realSlug = await registry.resolveSlug('nc-real-1', 'alice1');
    expect(realSlug).not.toBe('alice1');
    expect(realSlug).toBe('alice2'); // 6-char base collides -> 5-char "alice" + first free digit "2"
    expect(realSlug).toMatch(/^[a-z0-9]{1,6}$/);

    // Both rows persist independently, distinct netcowork_user_id keys.
    const rows = await sql`
      SELECT netcowork_user_id, slug FROM provision_users
      WHERE netcowork_user_id IN (${'cli:alice1'}, ${'nc-real-1'})
      ORDER BY netcowork_user_id
    `;
    expect(rows).toEqual([
      { netcowork_user_id: 'cli:alice1', slug: 'alice1' },
      { netcowork_user_id: 'nc-real-1', slug: 'alice2' },
    ]);

    // Re-resolving the CLI row's own identity still returns its own slug —
    // the two identities never merge.
    expect(await registry.resolveSlug('cli:alice1', 'alice1')).toBe('alice1');
  });

  test('concurrent resolveSlug for the SAME user races safely to one slug', async () => {
    const [a, b] = await Promise.all([
      registry.resolveSlug('nc-race', 'bob'),
      registry.resolveSlug('nc-race', 'bob'),
    ]);
    expect(a).toBe(b);
    const rows = await sql`SELECT slug FROM provision_users WHERE netcowork_user_id = ${'nc-race'}`;
    expect(rows.length).toBe(1);
  });
});

describe('upsertDevice / getDevice / listDevices / retireDevice', () => {
  async function seedUser(id: string, slug: string) {
    await sql`INSERT INTO provision_users (netcowork_user_id, slug, username) VALUES (${id}, ${slug}, ${slug})`;
  }

  test('upsertDevice on a new (user, device) pair reports created=true', async () => {
    await seedUser('nc-1', 'alice1');
    const result = await registry.upsertDevice('nc-1', 'laptop', {
      clientId: 'client-a', pubkeyFp: 'fp-a', deviceName: 'Alice Laptop',
    });
    expect(result.created).toBe(true);
    const device = await registry.getDevice('nc-1', 'laptop');
    expect(device).toMatchObject({
      userId: 'nc-1', deviceId: 'laptop', clientId: 'client-a', pubkeyFp: 'fp-a', deviceName: 'Alice Laptop',
    });
    expect(device?.retiredAt).toBeNull();
  });

  test('upsertDevice on an existing (user, device) pair reports created=false and overwrites fields', async () => {
    await seedUser('nc-1', 'alice1');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
    const result = await registry.upsertDevice('nc-1', 'laptop', {
      clientId: 'client-b', pubkeyFp: 'fp-b', deviceName: 'renamed',
    });
    expect(result.created).toBe(false);
    const device = await registry.getDevice('nc-1', 'laptop');
    expect(device).toMatchObject({ clientId: 'client-b', pubkeyFp: 'fp-b', deviceName: 'renamed' });
  });

  test('upsertDevice on a retired device un-retires it (retired_at reset to NULL)', async () => {
    await seedUser('nc-1', 'alice1');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
    await registry.retireDevice('alice1', 'laptop');
    expect((await registry.getDevice('nc-1', 'laptop'))?.retiredAt).not.toBeNull();

    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-c', pubkeyFp: 'fp-c' });
    expect((await registry.getDevice('nc-1', 'laptop'))?.retiredAt).toBeNull();
  });

  test('getDevice returns null when the device row does not exist', async () => {
    await seedUser('nc-1', 'alice1');
    expect(await registry.getDevice('nc-1', 'nope')).toBeNull();
  });

  test('getDeviceBySlug resolves by (slug, device_id) — the lookup shape every provision-flow caller actually has on hand', async () => {
    // Regression coverage: runProvisionCore's ProvisionRegistryOps.getDevice
    // contract (src/commands/provision.ts) is documented as taking the USER
    // SLUG, not the opaque netcowork_user_id — the CLI, the HTTP endpoint,
    // and `provision revoke` all only ever have the slug in hand. Calling
    // `registry.getDevice(slug, deviceId)` directly (pre-fix production
    // wiring) silently returns null forever, because `getDevice` filters on
    // `user_id`, not a join through `provision_users.slug`. That's what
    // `getDeviceBySlug` is for.
    await seedUser('nc-1', 'alice1');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });

    expect(await registry.getDeviceBySlug('alice1', 'laptop')).toMatchObject({
      userId: 'nc-1', deviceId: 'laptop', clientId: 'client-a',
    });
    // Confirms the failure mode this method fixes: the raw user_id lookup
    // with a slug value finds nothing (slug !== netcowork_user_id in general).
    expect(await registry.getDevice('alice1', 'laptop')).toBeNull();
    expect(await registry.getDeviceBySlug('alice1', 'nope')).toBeNull();
    expect(await registry.getDeviceBySlug('ghost-slug', 'laptop')).toBeNull();
  });

  describe('getActiveDeviceBySlug (cowork M4 final-review C1 fix)', () => {
    test('returns the row when active (retired_at IS NULL) — same shape as getDeviceBySlug', async () => {
      await seedUser('nc-1', 'alice1');
      await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
      expect(await registry.getActiveDeviceBySlug('alice1', 'laptop')).toMatchObject({
        userId: 'nc-1', deviceId: 'laptop', clientId: 'client-a',
      });
    });

    test('returns null for a RETIRED row, even though getDeviceBySlug still finds it', async () => {
      // This is the actual C1 bug: pre-fix, the production wiring called
      // getDeviceBySlug (which returns retired rows), so a swept/revoked
      // device's next provision took the "rerun" branch (rescope/rotate a
      // client_id whose OAuth client was already deleted) instead of
      // "register" — and 500'd. getActiveDeviceBySlug is what closes that.
      await seedUser('nc-1', 'alice1');
      await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
      await registry.retireDevice('alice1', 'laptop');

      expect(await registry.getDeviceBySlug('alice1', 'laptop')).not.toBeNull(); // still visible here
      expect(await registry.getActiveDeviceBySlug('alice1', 'laptop')).toBeNull(); // but not here

      // And re-provisioning (upsertDevice) un-retires it, same as before.
      await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-b', pubkeyFp: 'fp-b' });
      expect(await registry.getActiveDeviceBySlug('alice1', 'laptop')).toMatchObject({ clientId: 'client-b' });
    });

    test('returns null when the (slug, device) pair does not exist at all', async () => {
      await seedUser('nc-1', 'alice1');
      expect(await registry.getActiveDeviceBySlug('alice1', 'nope')).toBeNull();
      expect(await registry.getActiveDeviceBySlug('ghost-slug', 'laptop')).toBeNull();
    });
  });

  test('two devices for one user coexist independently', async () => {
    await seedUser('nc-1', 'alice1');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
    await registry.upsertDevice('nc-1', 'phone', { clientId: 'client-b', pubkeyFp: 'fp-b' });
    const devices = await registry.listDevices('alice1');
    expect(devices.map(d => d.deviceId).sort()).toEqual(['laptop', 'phone']);
  });

  test('listDevices scopes by slug — a different user is not returned', async () => {
    await seedUser('nc-1', 'alice1');
    await seedUser('nc-2', 'bob2');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
    await registry.upsertDevice('nc-2', 'laptop', { clientId: 'client-x', pubkeyFp: 'fp-x' });
    const devices = await registry.listDevices('alice1');
    expect(devices.length).toBe(1);
    expect(devices[0].clientId).toBe('client-a');
  });

  test('retireDevice marks retired_at and throws for an unknown device', async () => {
    await seedUser('nc-1', 'alice1');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
    await registry.retireDevice('alice1', 'laptop');
    const device = await registry.getDevice('nc-1', 'laptop');
    expect(device?.retiredAt).toBeInstanceOf(Date);

    await expect(registry.retireDevice('alice1', 'ghost')).rejects.toThrow();
    await expect(registry.retireDevice('ghost-slug', 'laptop')).rejects.toThrow();
  });
});

describe('listAllActiveDevices (cowork M4 Task 3 — device sweep support)', () => {
  async function seedUser(id: string, slug: string) {
    await sql`INSERT INTO provision_users (netcowork_user_id, slug, username) VALUES (${id}, ${slug}, ${slug})`;
  }

  test('listAllActiveDevices returns only non-retired devices across ALL users, with slug attached', async () => {
    await seedUser('nc-1', 'alice1');
    await seedUser('nc-2', 'bob2');
    await registry.upsertDevice('nc-1', 'laptop', { clientId: 'client-a', pubkeyFp: 'fp-a' });
    await registry.upsertDevice('nc-1', 'phone', { clientId: 'client-b', pubkeyFp: 'fp-b' });
    await registry.upsertDevice('nc-2', 'desktop', { clientId: 'client-c', pubkeyFp: 'fp-c' });
    await registry.retireDevice('alice1', 'phone');

    const active = await registry.listAllActiveDevices();
    expect(active.map(d => `${d.slug}@${d.deviceId}`).sort()).toEqual(['alice1@laptop', 'bob2@desktop']);
    const laptop = active.find(d => d.deviceId === 'laptop');
    expect(laptop).toMatchObject({ slug: 'alice1', clientId: 'client-a' });
    expect(laptop?.lastProvisionedAt).toBeInstanceOf(Date);
  });

  test('listAllActiveDevices returns empty when nothing is provisioned', async () => {
    expect(await registry.listAllActiveDevices()).toEqual([]);
  });
});

test('cowork identity is stable across devices and distinct across coworkers and users', async () => {
  const [first, repeated] = await Promise.all([
    registry.resolveCoworkSlug('u1', 'suite-a', 'Alice'),
    registry.resolveCoworkSlug('u1', 'suite-a', 'Alice'),
  ]);
  expect(repeated).toBe(first);
  const otherSuite = await registry.resolveCoworkSlug('u1', 'suite-b', 'Alice');
  const otherUser = await registry.resolveCoworkSlug('u2', 'suite-a', 'Alice');
  const legacy = await registry.resolveSlug('u1', 'Alice');
  expect(new Set([first, otherSuite, otherUser, legacy]).size).toBe(4);
});

test('catalog route requires a live device, stable member and both exact grants', async () => {
  const { catalogAccess } = await import('../src/commands/serve-http-provision.ts');
  // The bootstrap fixture predates the access_members migration.
  const { getPGLiteFreshSchema } = await import('../src/core/pglite-fresh-schema.ts');
  const migrated = new PGlite({ extensions: { vector, pg_trgm } });
  try {
    await migrated.exec(getPGLiteFreshSchema(1536, 'test'));
    const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.reduce((s, part, i) => s + part + (i < values.length ? '$' + (i + 1) : ''), '');
      return (await migrated.query(query, values)).rows as any[];
    };
    const registry = new ProvisionRegistry({ sql });
    const access = catalogAccess(sql, 'team-a');
    const slug = await registry.resolveCoworkSlug('a1', 'suite-a', 'alice');
    const member = 'suite-a-alice';
    const personal = 'cap-' + slug;
    await sql`INSERT INTO sources (id, name) VALUES (${personal}, 'personal'), ('team-a', 'Team')`;
    await sql`INSERT INTO access_members (id) VALUES (${member})`;
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id, member_id, federated_read)
         VALUES ('catalog-client', 'catalog', ${personal}, ${member}, ARRAY[${personal}, 'team-a'])`;
    await registry.upsertDeviceBySlug(slug, 'pc', { clientId: 'catalog-client', pubkeyFp: 'fp' });
    const read = () => access('a1', 'suite-a', 'pc', 'fp');
    expect(await read()).toEqual({ slug, clientId: 'catalog-client', team: 'team-a' });
    expect(await access('a2', 'suite-a', 'pc', 'fp')).toBeNull();
    expect(await access('a1', 'suite-b', 'pc', 'fp')).toBeNull();
    expect(await access('a1', 'suite-a', 'pc', 'other')).toBeNull();
    const second = await registry.resolveCoworkSlug('a1', 'suite-b', 'alice');
    const personalB = 'cap-' + second;
    const memberB = 'suite-b-alice';
    await sql`INSERT INTO sources (id, name) VALUES (${personalB}, 'personal B')`;
    await sql`INSERT INTO access_members (id) VALUES (${memberB})`;
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id, member_id, federated_read)
         VALUES ('client-b', 'catalog B', ${personalB}, ${memberB}, ARRAY[${personalB}, 'team-a'])`;
    await registry.upsertDeviceBySlug(second, 'pc', { clientId: 'client-b', pubkeyFp: 'fp' });
    expect(await access('a1', 'suite-b', 'pc', 'fp')).toEqual({ slug: second, clientId: 'client-b', team: 'team-a' });
    expect(await catalogAccess(sql)('a1', 'suite-b', 'pc', 'fp')).toBeNull();
    const { reconcileCatalog } = await import('../src/commands/catalog-access.ts');
    const config = { general: 'team-general', coworkers: new Map([['suite-a', 'team-a']]) };
    const v2 = catalogAccess(sql, config);
    const lookup = () => v2('a1', 'suite-b', 'pc', 'fp');
    expect(await lookup()).toBeNull();
    await sql`INSERT INTO sources (id, name) VALUES ('team-general', 'General')`;
    await sql`UPDATE oauth_clients SET member_id = NULL WHERE client_id = 'client-b'`;
    expect(await reconcileCatalog(sql, config, second, false)).toBe(1);
    expect(await reconcileCatalog(sql, config, second, false)).toBe(1);
    expect(await lookup()).toEqual({ slug: second, clientId: 'client-b', general: 'team-general', team: null });
    expect(await access('a1', 'suite-b', 'pc', 'fp')).toBeNull();
    await reconcileCatalog(sql, config, second, true);
    expect(await lookup()).toBeNull();
    await reconcileCatalog(sql, config, slug, false);
    expect(await v2('a1', 'suite-a', 'pc', 'fp')).toEqual({ slug, clientId: 'catalog-client',
      general: 'team-general', team: 'team-a' });
    await sql`UPDATE access_members SET disabled_at = now() WHERE id = ${member}`;
    expect(await read()).toBeNull();
    await sql`UPDATE access_members SET disabled_at = NULL WHERE id = ${member}`;
    await sql`UPDATE oauth_clients SET federated_read = ARRAY[${personal}] WHERE client_id = 'catalog-client'`;
    expect(await read()).toBeNull();
  } finally {
    await migrated.close();
  }
}, 30_000);

test('domain members follow work number changes across active devices only', async () => {
  const { getPGLiteFreshSchema } = await import('../src/core/pglite-fresh-schema.ts');
  const { syncCatalogIdentity, bindCatalogMember, IdentityConflict } = await import('../src/commands/catalog-access.ts');
  const database = new PGlite({ extensions: { vector, pg_trgm } });
  try {
    await database.exec(getPGLiteFreshSchema(1536, 'test'));
    const sync = (name: string, device?: { id: string; fingerprint: string }, user = 's1', cowork = 'dev') =>
      database.transaction(tx => syncCatalogIdentity(async (strings, ...values) => {
        const query = strings.reduce((s, part, i) => s + part + (i < values.length ? '$' + (i + 1) : ''), '');
        return (await tx.query(query, values)).rows as any[];
      }, user, cowork, name, device));
    const query = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const stmt = strings.reduce((s, part, i) => s + part + (i < values.length ? '$' + (i + 1) : ''), '');
      return (await database.query(stmt, values)).rows as any[];
    };
    const r = new ProvisionRegistry({ sql: query });
    const { readLiveMember } = await import('../src/core/engine-sql/access-control.ts');
    const { identityFor, readersAllow } = await import('../src/core/access/principals.ts');
    const identity = async (client: string) => {
      const member = await readLiveMember({
        executeRaw: async <T>(stmt: string, params?: unknown[]) => (await database.query<T>(stmt, params)).rows,
      }, 'oauth_client', client);
      return member ? identityFor(member.id, member.groups) : [];
    };
    const slug = await sync('001');
    const personal = 'cap-' + slug;
    await query`INSERT INTO sources (id, name) VALUES (${personal}, 'personal')`;
    for (const id of ['pc', 'cloud', 'retired']) {
      await query`INSERT INTO oauth_clients (client_id, client_name, source_id)
        VALUES (${id}, ${id}, ${personal})`;
      await bindCatalogMember(query, slug, id);
      await r.upsertDeviceBySlug(slug, id, { clientId: id, pubkeyFp: 'fp' });
    }
    await query`UPDATE provision_devices SET retired_at = now() WHERE device_id = 'retired'`;
    const opsSlug = await sync('001', undefined, 's1', 'ops');
    await query`INSERT INTO sources (id, name) VALUES (${'cap-' + opsSlug}, 'ops')`;
    await query`INSERT INTO oauth_clients (client_id, client_name, source_id)
      VALUES ('ops', 'ops', ${'cap-' + opsSlug})`;
    await bindCatalogMember(query, opsSlug, 'ops');
    const devOnly = { readable_by: ['group:cowork-dev'] };
    const shared = { readable_by: ['group:cowork-dev', 'group:cowork-ops'] };
    expect(readersAllow(devOnly, await identity('pc'))).toBe(true);
    expect(readersAllow(devOnly, await identity('ops'))).toBe(false);
    expect(readersAllow(shared, await identity('ops'))).toBe(true);
    expect(readersAllow(shared, await identity('cloud'))).toBe(true);
    expect(await query`SELECT * FROM access_group_members ORDER BY group_id`).toEqual([
      { group_id: 'cowork-dev', member_id: 'dev-001' }, { group_id: 'cowork-ops', member_id: 'ops-001' }]);
    const device = { id: 'cloud', fingerprint: 'fp' };
    await expect(sync('002', { ...device, id: 'retired' })).rejects.toThrow(IdentityConflict);
    await expect(sync('002', { ...device, fingerprint: 'bad' })).rejects.toThrow(IdentityConflict);
    await expect(sync('001', undefined, 's2')).rejects.toThrow(IdentityConflict);
    expect(await query`SELECT slug FROM provision_users WHERE business_user_id = 's2'`).toEqual([]);
    await query`INSERT INTO access_groups (id) VALUES ('extra')`;
    await query`INSERT INTO access_group_members VALUES ('extra', 'dev-001')`;
    expect(await sync('002', device)).toBe(slug);
    expect(await sync('002', device)).toBe(slug);
    await expect(sync('001', device)).rejects.toThrow(IdentityConflict);
    expect(await identity('retired')).toEqual([]);
    expect(readersAllow(devOnly, await identity('cloud'))).toBe(true);
    expect(readersAllow({ readable_by: 'member:dev-001' }, await identity('pc'))).toBe(false);
    expect(readersAllow({ readable_by: 'member:dev-002' }, await identity('pc'))).toBe(true);
    expect(await query`SELECT client_id, member_id FROM oauth_clients ORDER BY client_id`).toEqual([
      { client_id: 'cloud', member_id: 'dev-002' }, { client_id: 'ops', member_id: 'ops-001' },
      { client_id: 'pc', member_id: 'dev-002' },
      { client_id: 'retired', member_id: 'dev-001' }]);
    expect(await query`SELECT * FROM access_group_members ORDER BY group_id`).toEqual([
      { group_id: 'cowork-dev', member_id: 'dev-002' }, { group_id: 'cowork-ops', member_id: 'ops-001' },
      { group_id: 'extra', member_id: 'dev-002' }]);
    expect(await query`SELECT id FROM access_members WHERE disabled_at IS NOT NULL`).toEqual([{ id: 'dev-001' }]);
  } finally {
    await database.close();
  }
}, 45_000);

test('new workspace reads follow the active user and Cowork device binding', async () => {
  const mine = await registry.resolveCoworkSlug('u1', 'suite-a', 'Alice');
  const other = await registry.resolveCoworkSlug('u1', 'suite-b', 'Alice');
  const source = 'ws-' + mine + '-docs';
  for (const id of ['cap-' + mine, 'cap-' + other, source]) {
    await sql`INSERT INTO sources (id, name) VALUES (${id}, ${id})`;
  }
  for (const [device, slug] of [['pc', mine], ['cloud', mine], ['old', mine], ['other', other]]) {
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id)
      VALUES (${device}, ${device}, ${'cap-' + slug})`;
    await registry.upsertDeviceBySlug(slug, device, { clientId: device, pubkeyFp: 'fp-' + device });
  }
  await registry.retireDevice(mine, 'old');
  await registry.grantWorkspaceRead(source);
  await registry.grantWorkspaceRead(source);
  expect(await sql`SELECT client_id, federated_read FROM oauth_clients ORDER BY client_id`).toEqual([
    { client_id: 'cloud', federated_read: [source] }, { client_id: 'old', federated_read: [] },
    { client_id: 'other', federated_read: [] }, { client_id: 'pc', federated_read: [source] },
  ]);
  await sql`UPDATE sources SET last_commit = 'commit-a' WHERE id = ${source}`;
  expect(await registry.indexedWorkspace('u1', 'suite-a', 'docs')).toBe('commit-a');
  expect(await registry.indexedWorkspace('u1', 'suite-b', 'docs')).toBeNull();
});
