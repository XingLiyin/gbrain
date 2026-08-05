// v0.38 active-pack loader smoke tests (T-AP boundary helper).
//
// Covers: 7-tier resolution chain with config-driven inputs, tier-1
// trust gate (remote=true rejects per-call opt), gbrain-base loads from
// bundled path, custom pack via test-injected locator.

import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadActivePack,
  resolveActivePackNameOnly,
  __setPackLocatorForTests,
  _resetPackLocatorForTests,
  _resetPackCacheForTests,
} from '../src/core/schema-pack/index.ts';
import { withEnv } from './helpers/with-env.ts';

describe('loadActivePack boundary helper', () => {
  beforeAll(() => {
    // Tests use the real bundled gbrain-base for tier-7 default; per-test
    // overrides via __setPackLocatorForTests when injecting synthetic packs.
  });
  afterAll(() => {
    _resetPackLocatorForTests();
    _resetPackCacheForTests();
  });

  test('default resolution loads gbrain-base from bundled path', async () => {
    _resetPackCacheForTests();
    const pack = await loadActivePack({ cfg: null, remote: false });
    expect(pack.manifest.name).toBe('gbrain-base');
    expect(pack.manifest.extends).toBeNull();
    expect(pack.manifest.page_types.length).toBeGreaterThan(0);
  });

  test('tier-1 per-call wins when remote=false', async () => {
    _resetPackCacheForTests();
    const result = resolveActivePackNameOnly({
      cfg: null,
      remote: false,
      perCall: 'custom-pack',
    });
    expect(result).toEqual({ pack_name: 'custom-pack', source: 'per-call' });
  });

  test('tier-1 per-call IGNORED when remote=true (D13 trust gate)', () => {
    const result = resolveActivePackNameOnly({
      cfg: { engine: 'pglite', schema_pack: 'config-pack' } as never,
      remote: true,
      perCall: 'malicious-pack',
    });
    // The resolver should land on config-pack (tier-6), not malicious-pack.
    expect(result.pack_name).toBe('config-pack');
    expect(result.source).toBe('home-config');
  });

  test('tier-2 env var GBRAIN_SCHEMA_PACK wins over tier-6 home config', async () => {
    await withEnv({ GBRAIN_SCHEMA_PACK: 'env-pack' }, async () => {
      const result = resolveActivePackNameOnly({
        cfg: { engine: 'pglite', schema_pack: 'home-pack' } as never,
        remote: false,
      });
      expect(result.pack_name).toBe('env-pack');
      expect(result.source).toBe('env');
    });
  });

  test('tier-3 per-source DB config beats tier-4 brain-wide', () => {
    const result = resolveActivePackNameOnly({
      cfg: null,
      remote: false,
      sourceId: 'zion',
      perSourceDb: new Map([['zion', 'family-archive']]),
      dbConfig: 'main-pack',
    });
    expect(result.pack_name).toBe('family-archive');
    expect(result.source).toBe('per-source-db');
  });

  test('tier-7 default falls back to gbrain-base when nothing set', () => {
    const result = resolveActivePackNameOnly({ cfg: null, remote: false });
    expect(result.pack_name).toBe('gbrain-base');
    expect(result.source).toBe('default');
  });

  test('UnknownPackError when configured pack is missing from disk', async () => {
    _resetPackCacheForTests();
    // Inject locator that returns null for everything (simulates missing pack)
    __setPackLocatorForTests(() => null);
    try {
      await expect(loadActivePack({
        cfg: { engine: 'pglite', schema_pack: 'nonexistent' } as never,
        remote: false,
      })).rejects.toThrow(/unknown schema pack: nonexistent/);
    } finally {
      _resetPackLocatorForTests();
    }
  });

  test('injected locator overrides default disk path', async () => {
    _resetPackCacheForTests();
    // Build a minimal pack on the fly; write it to a temp file the
    // locator can return.
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-test-pack-'));
    const yamlPath = join(dir, 'pack.yaml');
    writeFileSync(yamlPath, `api_version: gbrain-schema-pack-v1
name: injected-pack
version: 0.1.0
description: test
extends: null
page_types: []
link_types: []
`);

    __setPackLocatorForTests(name => name === 'injected-pack' ? yamlPath : null);
    try {
      const pack = await loadActivePack({
        cfg: { engine: 'pglite', schema_pack: 'injected-pack' } as never,
        remote: false,
      });
      expect(pack.manifest.name).toBe('injected-pack');
    } finally {
      _resetPackLocatorForTests();
    }
  });

  test('pack identity is stable across loads of same manifest', async () => {
    _resetPackCacheForTests();
    const pack1 = await loadActivePack({ cfg: null, remote: false });
    _resetPackCacheForTests();
    const pack2 = await loadActivePack({ cfg: null, remote: false });
    expect(pack1.identity).toBe(pack2.identity);
    expect(pack1.manifest_sha8).toBe(pack2.manifest_sha8);
    expect(pack1.alias_closure_hash).toBe(pack2.alias_closure_hash);
  });
});

// T4.5: tier-5 `gbrain.yml` `schema:` was previously unreachable dead code —
// `ResolutionInput.gbrainYml` had no caller that ever populated it. Now
// `LoadActivePackInput.sourceRoot` threads the on-disk source root through
// to `buildResolutionInput`, which parses `<sourceRoot>/gbrain.yml`'s
// `schema:` scalar via `storage-config.ts`'s `resolveGbrainYmlSchemaPack`.
//
// The cowork scenario this closes: a gitolite-mirrored repo writes
// `schema: cowork-workspace` at its root; `gbrain sync`/`gbrain import`
// against that checkout must activate the pack so pages type correctly
// (workspace-file/session/state) and `extract_atoms` picks up `session`'s
// `extractable: true` gate.
describe('loadActivePack tier-5 gbrain.yml sourceRoot wiring (T4.5)', () => {
  afterAll(() => {
    _resetPackLocatorForTests();
    _resetPackCacheForTests();
  });

  function withGbrainYml(content: string | null): { dir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-tier5-test-'));
    if (content !== null) writeFileSync(join(dir, 'gbrain.yml'), content);
    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  test('end-to-end: loadActivePack resolves the pack declared by sourceRoot/gbrain.yml', async () => {
    _resetPackCacheForTests();
    const { dir, cleanup } = withGbrainYml('schema: tier5-injected-pack\n');
    const packDir = mkdtempSync(join(tmpdir(), 'gbrain-tier5-pack-'));
    const yamlPath = join(packDir, 'pack.yaml');
    writeFileSync(yamlPath, `api_version: gbrain-schema-pack-v1
name: tier5-injected-pack
version: 0.1.0
description: test
extends: null
page_types: []
link_types: []
`);
    __setPackLocatorForTests((name) => (name === 'tier5-injected-pack' ? yamlPath : null));
    try {
      const resolution = resolveActivePackNameOnly({ cfg: null, remote: false, sourceRoot: dir });
      expect(resolution).toEqual({ pack_name: 'tier5-injected-pack', source: 'gbrain-yml' });

      const pack = await loadActivePack({ cfg: null, remote: false, sourceRoot: dir });
      expect(pack.manifest.name).toBe('tier5-injected-pack');
    } finally {
      _resetPackLocatorForTests();
      cleanup();
      rmSync(packDir, { recursive: true, force: true });
    }
  });

  test('fail-open: no gbrain.yml at sourceRoot falls through to tier-7 default', () => {
    const { dir, cleanup } = withGbrainYml(null);
    try {
      const resolution = resolveActivePackNameOnly({ cfg: null, remote: false, sourceRoot: dir });
      expect(resolution).toEqual({ pack_name: 'gbrain-base', source: 'default' });
    } finally {
      cleanup();
    }
  });

  test('fail-open: gbrain.yml with no schema: key falls through to tier-7 default', () => {
    const { dir, cleanup } = withGbrainYml('storage:\n  db_tracked:\n    - people/\n');
    try {
      const resolution = resolveActivePackNameOnly({ cfg: null, remote: false, sourceRoot: dir });
      expect(resolution).toEqual({ pack_name: 'gbrain-base', source: 'default' });
    } finally {
      cleanup();
    }
  });

  test('fail-open: gbrain.yml with an empty schema: value falls through to tier-7 default', () => {
    const { dir, cleanup } = withGbrainYml('schema:\n');
    try {
      const resolution = resolveActivePackNameOnly({ cfg: null, remote: false, sourceRoot: dir });
      expect(resolution).toEqual({ pack_name: 'gbrain-base', source: 'default' });
    } finally {
      cleanup();
    }
  });

  test('tier-5 wins over tier-6 home config', () => {
    const { dir, cleanup } = withGbrainYml('schema: cowork-workspace\n');
    try {
      const resolution = resolveActivePackNameOnly({
        cfg: { engine: 'pglite', schema_pack: 'home-pack' } as never,
        remote: false,
        sourceRoot: dir,
      });
      expect(resolution).toEqual({ pack_name: 'cowork-workspace', source: 'gbrain-yml' });
    } finally {
      cleanup();
    }
  });

  test('tier-4 brain-wide db-config wins over tier-5', () => {
    const { dir, cleanup } = withGbrainYml('schema: cowork-workspace\n');
    try {
      const resolution = resolveActivePackNameOnly({
        cfg: null,
        remote: false,
        sourceRoot: dir,
        dbConfig: 'db-config-pack',
      });
      expect(resolution).toEqual({ pack_name: 'db-config-pack', source: 'db-config' });
    } finally {
      cleanup();
    }
  });

  test('tier-3 per-source db config wins over tier-5', () => {
    const { dir, cleanup } = withGbrainYml('schema: cowork-workspace\n');
    try {
      const resolution = resolveActivePackNameOnly({
        cfg: null,
        remote: false,
        sourceRoot: dir,
        sourceId: 'zion',
        perSourceDb: new Map([['zion', 'family-archive']]),
      });
      expect(resolution).toEqual({ pack_name: 'family-archive', source: 'per-source-db' });
    } finally {
      cleanup();
    }
  });

  test('tier-2 env var wins over tier-5', async () => {
    const { dir, cleanup } = withGbrainYml('schema: cowork-workspace\n');
    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: 'env-pack' }, async () => {
        const resolution = resolveActivePackNameOnly({ cfg: null, remote: false, sourceRoot: dir });
        expect(resolution).toEqual({ pack_name: 'env-pack', source: 'env' });
      });
    } finally {
      cleanup();
    }
  });

  test('tier-1 per-call (remote=false) wins over tier-5', () => {
    const { dir, cleanup } = withGbrainYml('schema: cowork-workspace\n');
    try {
      const resolution = resolveActivePackNameOnly({
        cfg: null,
        remote: false,
        sourceRoot: dir,
        perCall: 'per-call-pack',
      });
      expect(resolution).toEqual({ pack_name: 'per-call-pack', source: 'per-call' });
    } finally {
      cleanup();
    }
  });

  test('explicit gbrainYml input wins over sourceRoot-derived value (test seam / override)', () => {
    const { dir, cleanup } = withGbrainYml('schema: cowork-workspace\n');
    try {
      const resolution = resolveActivePackNameOnly({
        cfg: null,
        remote: false,
        sourceRoot: dir,
        gbrainYml: 'explicit-override-pack',
      });
      expect(resolution).toEqual({ pack_name: 'explicit-override-pack', source: 'gbrain-yml' });
    } finally {
      cleanup();
    }
  });
});
