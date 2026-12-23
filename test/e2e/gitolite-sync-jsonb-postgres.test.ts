import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hasDatabase, setupDB, teardownDB, getEngine } from './helpers.ts';
import { markVanishedCatalogsUnavailable } from '../../src/commands/gitolite-sync.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';

const describeE2E = hasDatabase() ? describe : describe.skip;

describeE2E('Gitolite catalog availability on Postgres', () => {
  beforeAll(async () => { await setupDB(); }, 60_000);
  afterAll(async () => { await teardownDB(); }, 60_000);

  test('discovered and empty repository lists are JSONB arrays, not string scalars', async () => {
    await getEngine().transaction(async tx => {
      // Shadow the real sources table for this transaction so no other catalog is affected.
      await tx.executeRaw(`CREATE TEMP TABLE sources (id text PRIMARY KEY, config jsonb) ON COMMIT DROP`);
      await tx.executeRaw(`INSERT INTO sources VALUES
        ('team-dev', '{"netlive_catalog_repo":"cowork/dev","netlive_catalog_available":true,"federated":false}'),
        ('team-sales', '{"netlive_catalog_repo":"cowork/sales","netlive_catalog_available":true}'),
        ('team-general', '{"netlive_catalog_repo":"general","netlive_catalog_available":true}'),
        ('workspace', '{}')`);
      const sql = sqlQueryForEngine(tx);
      const availability = () => sql`SELECT id, config->>'netlive_catalog_available' AS available FROM sources ORDER BY id`;

      await markVanishedCatalogsUnavailable(sql, ['cowork/dev', 'general']);
      expect(await availability()).toEqual([
        { id: 'team-dev', available: 'true' },
        { id: 'team-general', available: 'true' },
        { id: 'team-sales', available: 'false' },
        { id: 'workspace', available: null },
      ]);

      await markVanishedCatalogsUnavailable(sql, []);
      expect(await availability()).toEqual([
        { id: 'team-dev', available: 'false' },
        { id: 'team-general', available: 'true' },
        { id: 'team-sales', available: 'false' },
        { id: 'workspace', available: null },
      ]);
      expect(await sql`SELECT config->>'federated' AS federated FROM sources WHERE id = 'team-dev'`)
        .toEqual([{ federated: 'false' }]);
    });
  });
});
