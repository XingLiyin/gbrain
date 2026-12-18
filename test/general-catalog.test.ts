import { expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { generalCatalog } from '../src/commands/general-catalog.ts';
import { catalogSources, registerCatalogSource } from '../src/commands/catalog-sources.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { ProvisionRegistry } from '../src/core/provision-registry.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { hashToken } from '../src/core/utils.ts';
import { netliveCatalogMcpResult, reconcileCatalog, recordCatalogDevice } from '../src/commands/catalog-access.ts';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('general browsing only projects public capability pages in the selected source', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources(id, name) VALUES ('team-general', 'General'), ('team-dev', 'Dev')");
    const slug = 'capabilities/mcp/browser/capability';
    const prompt = 'capabilities/mcp/browser/prompts/p-001';
    const put = async (path: string, text: string, frontmatter = {}, sourceId = 'team-general', type = 'agent-capability') => {
      const fields = Object.entries({ title: text, type, ...frontmatter })
        .map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n');
      await importFromContent(engine, path, '---\n' + fields + '\n---\n\n' + text, { sourceId, noEmbed: true });
    };
    await put(slug, 'Public browser');
    await put(prompt, 'Zephyrcatalog', { merged_into: slug });
    await put(slug, 'Other team', {}, 'team-dev');
    await put('unrelated', 'Wrong location');
    await put('capabilities/wrong', 'Wrong type', {}, 'team-general', 'concept');
    await put('capabilities/hidden', 'Restricted', { readable_by: ['member:alice'] });
    const browse = generalCatalog(engine, 'team-general');
    const list = await browse({ offset: 0 });
    expect(list).toHaveProperty('results');
    if (!list?.results) throw new Error('Missing page list');
    expect(list.results.map(row => row.slug).sort()).toEqual([slug, prompt]);
    const detail = await browse({ slug, offset: 0 });
    expect(detail).toMatchObject({ title: expect.stringContaining('Public browser'), slug, source_id: 'team-general' });
    expect(detail).toMatchObject({ content: expect.stringContaining('Public browser') });
    expect(detail).toHaveProperty('revision');
    expect(await browse({ slug: 'capabilities/wrong', offset: 0 })).toBeNull();
    const hits = await browse({ q: 'Zephyrcatalog', offset: 0 });
    expect(hits).toEqual({ results: [expect.objectContaining({ slug, title: expect.stringContaining('Public browser') })] });
    await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'team-general'");
    await expect(browse({ slug, offset: 0 })).rejects.toThrow('General catalog unavailable');
  } finally {
    await engine.disconnect();
  }
}, 90_000);


test('Netlive source registration grants enrolled Cowork devices and recall only reads grants', async () => {
  const engine = new PGLiteEngine();
  const dir = mkdtempSync(join(tmpdir(), 'netlive-catalog-'));
  try {
    await engine.connect({});
    await engine.initSchema();
    const checkout = join(dir, 'team-dev');
    mkdirSync(checkout);
    const sql = sqlQueryForEngine(engine);
    await engine.executeRaw("INSERT INTO sources(id, name) VALUES ('team-other', 'Unrelated')");
    await expect(registerCatalogSource(engine, 'team-other', join(dir, 'team-other'), 'cowork/other', false))
      .rejects.toThrow('Catalog source path');
    expect((await sql`SELECT local_path FROM sources WHERE id = 'team-other'`)[0].local_path).toBeNull();
    expect(await registerCatalogSource(engine, 'team-dev', checkout, 'cowork/dev', true)).toBe('added');
    expect((await catalogSources(sql, 'team-general')).coworkers.size).toBe(0);

    const registry = new ProvisionRegistry({ sql });
    const slug = await registry.resolveCoworkSlug('alice', 'dev', '00123');
    const personal = 'cap-' + slug;
    await sql`INSERT INTO sources (id, name) VALUES (${personal}, 'personal'), ('team-general', 'General')`;
    await sql`INSERT INTO access_members (id) VALUES ('dev-00123')`;
    await sql`INSERT INTO access_groups (id) VALUES ('cowork-dev')`;
    await sql`INSERT INTO access_group_members (group_id, member_id) VALUES ('cowork-dev', 'dev-00123')`;
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id, member_id, federated_read, scope)
      VALUES ('netlive-device', 'device', ${personal}, 'dev-00123', ARRAY[${personal}, 'team-general'], 'read')`;
    await registry.upsertDeviceBySlug(slug, 'pc', { clientId: 'netlive-device', pubkeyFp: 'fp' });
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id, member_id, federated_read, scope)
      VALUES ('second-device', 'device', ${personal}, 'dev-00123', ARRAY[${personal}], 'read'),
        ('retired-device', 'device', ${personal}, 'dev-00123', ARRAY[${personal}], 'read'),
        ('unregistered-device', 'device', ${personal}, 'dev-00123', ARRAY[${personal}], 'read')`;
    await registry.upsertDeviceBySlug(slug, 'pc2', { clientId: 'second-device', pubkeyFp: 'fp2' });
    await registry.upsertDeviceBySlug(slug, 'retired-pc', { clientId: 'retired-device', pubkeyFp: 'fp3' });
    await sql`UPDATE provision_devices SET retired_at = now() WHERE client_id = 'retired-device'`;

    // The same user in a different Cowork has a separate device and member.
    const opsSlug = await registry.resolveCoworkSlug('alice', 'ops', '00123');
    const opsPersonal = 'cap-' + opsSlug;
    await sql`INSERT INTO sources (id, name) VALUES (${opsPersonal}, 'ops personal')`;
    await sql`INSERT INTO access_members (id) VALUES ('ops-00123')`;
    await sql`INSERT INTO access_groups (id) VALUES ('cowork-ops')`;
    await sql`INSERT INTO access_group_members (group_id, member_id) VALUES ('cowork-ops', 'ops-00123')`;
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id, member_id, federated_read, scope)
      VALUES ('ops-device', 'ops device', ${opsPersonal}, 'ops-00123', ARRAY[${opsPersonal}, 'team-general'], 'read')`;
    await registry.upsertDeviceBySlug(opsSlug, 'pc', { clientId: 'ops-device', pubkeyFp: 'ops-fp' });

    expect(await registerCatalogSource(engine, 'team-dev', checkout, 'cowork/dev', true)).toBe('exists');
    const deviceToken = 'test-device-token';
    await sql`INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at)
      VALUES (${hashToken(deviceToken)}, 'access', 'netlive-device', ARRAY['read'], ${Math.floor(Date.now() / 1000) + 600})`;
    const oauth = new GBrainOAuthProvider({ sql, transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const verify = async (token: string) => await oauth.verifyAccessToken(token) as unknown as AuthInfo;
    const auth = await verify(deviceToken);
    expect(auth.allowedSources).toEqual([personal, 'team-general']);
    const teamSlug = 'capabilities/cloud-skill/zephyr/capability';
    const personalSlug = 'capabilities/cloud-skill/owned/capability';
    const generalSlug = 'capabilities/mcp/browser/capability';
    await importFromContent(engine, personalSlug, '---\ntitle: Zephyrdevice owned\ntype: agent-capability\n---\n\nZephyrdevice',
      { sourceId: personal, noEmbed: true });
    await importFromContent(engine, generalSlug, '---\ntitle: Zephyrdevice browser\ntype: agent-capability\n---\n\nZephyrdevice',
      { sourceId: 'team-general', noEmbed: true });
    const params = { query: 'Zephyrdevice', expand: false, types: ['agent-capability'], source_ids: [personal, 'team-dev', 'team-general'] };
    const denied = await dispatchToolCall(engine, 'query', params, { remote: true, transport: 'http', sourceId: personal, auth });
    expect(denied.isError).toBe(true);
    const authorize = netliveCatalogMcpResult(engine, 'team-general');
    let verifications = 0;
    const trackedVerify = async (token: string) => { verifications++; return verify(token); };
    const read = (granted: AuthInfo, effective: Record<string, unknown> = params) => dispatchToolCall(engine, 'query', effective,
      { remote: true, transport: 'http', sourceId: personal, auth: granted });
    const assertPartial = (result: Awaited<ReturnType<typeof read>>) => {
      expect(result.isError).not.toBe(true);
      const content = JSON.stringify(result.content);
      expect(content).toContain(personalSlug);
      expect(content).toContain(generalSlug);
      expect(content).not.toContain(teamSlug);
    };
    // An ungranted source is omitted using the already verified device grant.
    let retries = 0;
    const partial = await authorize(auth, 'query', params, denied, trackedVerify, (granted, effective) => {
      retries++;
      expect(effective?.source_ids).toEqual([personal, 'team-general']);
      return read(granted, effective);
    });
    assertPartial(partial);
    expect(retries).toBe(1);
    expect(verifications).toBe(0);
    const inventory = { source_ids: [personal, 'team-dev'], type: 'agent-capability', slug_prefix: 'capabilities/cloud-skill/' };
    const runInventory = (granted: AuthInfo, effective: Record<string, unknown> = inventory) => dispatchToolCall(engine, 'list_pages', effective,
      { remote: true, transport: 'http', sourceId: personal, auth: granted });
    const inventoryDenied = await runInventory(auth);
    const listed = await authorize(auth, 'list_pages', inventory, inventoryDenied, trackedVerify, runInventory);
    expect(listed.isError).not.toBe(true);
    expect(JSON.stringify(listed.content)).toContain(personalSlug);
    expect(JSON.stringify(listed.content)).not.toContain(teamSlug);
    const strictInventory = { ...inventory, include_deleted: true };
    const strictDenied = await runInventory(auth, strictInventory);
    expect(await authorize(auth, 'list_pages', strictInventory, strictDenied, trackedVerify, runInventory)).toEqual(strictDenied);
    expect(verifications).toBe(0);

    const cases: [AuthInfo, string, Record<string, unknown>][] = [
      [{ ...auth, member: { id: 'dev-00123', groups: [] } }, 'query', params],
      [{ ...auth, principal: { kind: 'legacy_token', id: 'netlive-device' } }, 'query', params],
      [{ ...auth, clientId: 'unregistered', principal: { kind: 'oauth_client', id: 'unregistered' } }, 'query', params],
      [auth, 'query', { ...params, source_ids: [...params.source_ids, 'team-other'] }],
      [auth, 'query', { ...params, types: ['task-publication'] }],
      [auth, 'put_page', params],
    ];
    for (const [caller, op, args] of cases) {
      expect(await authorize(caller, op, args, denied, verify, read)).toEqual(denied);
    }
    // Registration and recall must never create a missing membership.
    await sql`DELETE FROM access_group_members WHERE group_id = 'cowork-dev' AND member_id = 'dev-00123'`;
    expect(await registerCatalogSource(engine, 'team-dev', checkout, 'cowork/dev', false)).toBe('exists');
    expect(await authorize(auth, 'query', params, denied, verify, read)).toEqual(denied);
    expect((await sql`SELECT federated_read FROM oauth_clients WHERE client_id = 'netlive-device'`)[0].federated_read).toEqual([personal, 'team-general']);
    expect((await sql`SELECT member_id FROM access_group_members WHERE group_id = 'cowork-dev'`).length).toBe(0);
    await sql`INSERT INTO access_group_members (group_id, member_id) VALUES ('cowork-dev', 'dev-00123')`;
    await sql`UPDATE provision_devices SET retired_at = now() WHERE client_id = 'netlive-device'`;
    expect(await registerCatalogSource(engine, 'team-dev', checkout, 'cowork/dev', false)).toBe('exists');
    expect(await authorize(auth, 'query', params, denied, verify, read)).toEqual(denied);
    await sql`UPDATE provision_devices SET retired_at = NULL WHERE client_id = 'netlive-device'`;
    const before = (await sql`SELECT grant_revision FROM oauth_clients WHERE client_id = 'netlive-device'`)[0].grant_revision;
    // Even with the registered source and a valid member, recall cannot create a grant.
    const results = await Promise.all(Array.from({ length: 5 }, () => authorize(auth, 'query', params, denied, verify, read)));
    for (const result of results) assertPartial(result);
    expect(Number((await sql`SELECT grant_revision FROM oauth_clients WHERE client_id = 'netlive-device'`)[0].grant_revision)).toBe(Number(before));
    // Re-registering the source grants every eligible device even before indexing.
    await Promise.all(Array.from({ length: 3 }, () => registerCatalogSource(engine, 'team-dev', checkout, 'cowork/dev', false)));
    expect(Number((await sql`SELECT grant_revision FROM oauth_clients WHERE client_id = 'netlive-device'`)[0].grant_revision)).toBe(Number(before) + 1);
    expect((await sql`SELECT last_commit FROM sources WHERE id = 'team-dev'`)[0].last_commit).toBeNull();
    expect([...(await catalogSources(sql, 'team-general')).coworkers]).toEqual([['dev', 'team-dev']]);
    const grants = await sql`SELECT client_id, federated_read FROM oauth_clients ORDER BY client_id`;
    expect(grants.find(row => row.client_id === 'second-device')?.federated_read).toEqual([personal, 'team-dev']);
    expect(grants.find(row => row.client_id === 'retired-device')?.federated_read).toEqual([personal]);
    expect(grants.find(row => row.client_id === 'unregistered-device')?.federated_read).toEqual([personal]);
    expect(grants.find(row => row.client_id === 'ops-device')?.federated_read).toEqual([opsPersonal, 'team-general']);
    // New enrollment between registration and indexing gets the same read permission.
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id, member_id, federated_read, scope)
      VALUES ('new-device', 'new device', ${personal}, 'dev-00123', ARRAY[${personal}], 'read')`;
    await engine.transaction(tx => recordCatalogDevice(sqlQueryForEngine(tx), 'team-general', slug, 'new-pc',
      { clientId: 'new-device', pubkeyFp: 'new-fp' }));
    expect((await sql`SELECT federated_read FROM oauth_clients WHERE client_id = 'new-device'`)[0].federated_read).toEqual([personal, 'team-dev', 'team-general']);
    const revision = async () => Number((await sql`SELECT grant_revision FROM oauth_clients WHERE client_id = 'new-device'`)[0].grant_revision);
    const reopen = () => engine.transaction(tx => recordCatalogDevice(sqlQueryForEngine(tx), 'team-general', slug, 'new-pc',
      { clientId: 'new-device', pubkeyFp: 'new-fp' }));
    const initialRevision = await revision();
    await reopen();
    expect(await revision()).toBe(initialRevision);
    const workspace = 'ws-' + slug + '-new';
    await sql`INSERT INTO sources (id, name) VALUES (${workspace}, 'workspace')`;
    await reopen();
    expect(await revision()).toBe(initialRevision + 1);
    expect((await sql`SELECT federated_read FROM oauth_clients WHERE client_id = 'new-device'`)[0].federated_read)
      .toEqual([personal, workspace, 'team-dev', 'team-general']);
    await sql`DELETE FROM sources WHERE id = ${workspace}`;
    await reopen();
    expect(await revision()).toBe(initialRevision + 2);
    await importFromContent(engine, teamSlug, '---\ntitle: Zephyrdevice\ntype: agent-capability\n---\n\nZephyrdevice',
      { sourceId: 'team-dev', noEmbed: true });
    await sql`UPDATE sources SET last_commit = 'indexed' WHERE id = 'team-dev'`;
    // The ordinary authenticated MCP read succeeds with the pre-existing device token.
    const granted = await verify(deviceToken);
    expect(granted.allowedSources).toEqual([personal, 'team-general', 'team-dev']);
    for (const [op, args] of [
      ['list_pages', { source_ids: ['team-dev'], type: 'agent-capability', slug_prefix: 'capabilities/cloud-skill/' }],
      ['get_page', { source_id: 'team-dev', slug: teamSlug }],
    ] as const) {
      const run = (caller: AuthInfo) => dispatchToolCall(engine, op, args,
        { remote: true, transport: 'http', sourceId: personal, auth: caller });
      const retrieved = await run(granted);
      expect(retrieved.isError).not.toBe(true);
      expect(JSON.stringify(retrieved.content)).toContain(teamSlug);
    }
    const result = await read(await verify(deviceToken));
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain(teamSlug);
    expect(await authorize(auth, 'query', params, result, verify, read)).toEqual(result);
    expect((await sql`SELECT federated_read FROM oauth_clients WHERE client_id = 'netlive-device'`)[0].federated_read).toEqual([personal, 'team-general', 'team-dev']);
    await engine.transaction(tx => reconcileCatalog(sqlQueryForEngine(tx), { general: 'team-general', coworkers: new Map([['dev', 'team-dev']]) }, slug, true));
    const revoked = await authorize(auth, 'query', params, denied, verify, read);
    expect(revoked.isError).not.toBe(true);
    expect(JSON.stringify(revoked.content)).toContain(personalSlug);
    expect(JSON.stringify(revoked.content)).not.toContain(teamSlug);
    expect(JSON.stringify(revoked.content)).not.toContain(generalSlug);
    // Neither re-enrollment nor a second new device can restore operator-revoked catalog access.
    await engine.transaction(tx => recordCatalogDevice(sqlQueryForEngine(tx), 'team-general', slug, 'new-pc',
      { clientId: 'new-device', pubkeyFp: 'new-fp' }));
    await sql`INSERT INTO oauth_clients (client_id, client_name, source_id, member_id, federated_read, scope)
      VALUES ('after-revoke', 'another device', ${personal}, 'dev-00123', ARRAY[${personal}], 'read')`;
    await engine.transaction(tx => recordCatalogDevice(sqlQueryForEngine(tx), 'team-general', slug, 'another-pc',
      { clientId: 'after-revoke', pubkeyFp: 'after-fp' }));
    await registerCatalogSource(engine, 'team-dev', checkout, 'cowork/dev', false);
    expect((await sql`SELECT federated_read FROM oauth_clients WHERE client_id = 'new-device'`)[0].federated_read).toEqual([personal]);
    expect((await sql`SELECT federated_read FROM oauth_clients WHERE client_id = 'after-revoke'`)[0].federated_read).toEqual([personal]);

    // The same user in a Cowork that has no catalog cannot read Dev pages or receive the Dev grant.
    const opsToken = 'test-ops-token';
    await sql`INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at)
      VALUES (${hashToken(opsToken)}, 'access', 'ops-device', ARRAY['read'], ${Math.floor(Date.now() / 1000) + 600})`;
    const opsAuth = await verify(opsToken);
    const opsParams = { ...params, source_ids: [opsPersonal, 'team-ops', 'team-general'] };
    let opsDispatches = 0;
    const opsRead = (caller: AuthInfo, effective: Record<string, unknown> = opsParams) => dispatchToolCall(engine, 'query', effective,
      { remote: true, transport: 'http', sourceId: opsPersonal, auth: caller });
    const opsDenied = await opsRead(opsAuth);
    expect(opsDenied.isError).toBe(true);
    for (let i = 0; i < 3; i++) {
      const result = await authorize(opsAuth, 'query', opsParams, opsDenied, trackedVerify, (caller, effective) => {
        opsDispatches++;
        expect(effective?.source_ids).toEqual([opsPersonal, 'team-general']);
        return opsRead(caller, effective);
      });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain(generalSlug);
      expect(JSON.stringify(result.content)).not.toContain(personalSlug);
      expect(JSON.stringify(result.content)).not.toContain(teamSlug);
    }
    expect(opsDispatches).toBe(3);
    expect(verifications).toBe(0);

    const opsCheckout = join(dir, 'team-ops');
    mkdirSync(opsCheckout);
    expect(await registerCatalogSource(engine, 'team-ops', opsCheckout, 'cowork/ops', false)).toBe('added');
    expect((await verify(opsToken)).allowedSources).toEqual([opsPersonal, 'team-general', 'team-ops']);
    expect((await verify(deviceToken)).allowedSources).toEqual([personal]);

    // A source archived between device verification and dispatch is excluded by the refreshed grant.
    await sql`UPDATE sources SET archived = true WHERE id = 'team-general'`;
    const archivedParams = { ...opsParams, source_ids: [opsPersonal, 'team-general'] };
    const archivedDenial = await opsRead(opsAuth, archivedParams);
    expect(archivedDenial.isError).toBe(true);
    expect(JSON.parse(archivedDenial.content[0].text).code).toBe('unknown_source');
    const afterArchive = await authorize(opsAuth, 'query', archivedParams, archivedDenial, verify,
      (caller, effective) => {
        expect(effective?.source_ids).toEqual([opsPersonal]);
        return opsRead(caller, effective);
      });
    expect(afterArchive.isError).not.toBe(true);
    expect(JSON.stringify(afterArchive.content)).not.toContain(generalSlug);
  } finally {
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
