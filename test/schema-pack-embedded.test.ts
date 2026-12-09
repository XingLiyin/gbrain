// Guard: every bundled pack must have an embedded YAML asset entry.
//
// Without the embedded tier, `bun build --compile` binaries can't locate any
// bundled pack (plain .yaml files aren't in the import graph) and every source
// silently degrades to legacy prefix typing — the M0 联调 2026-08-06 failure
// where cowork mirror repos got note/concept instead of the pack's
// workspace-file/session/state.

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { BUNDLED_PACK_NAMES } from '../src/core/schema-pack/bundled.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';

describe('bundled schema packs are embedded', () => {
  test('every BUNDLED_PACK_NAMES entry has an embedded asset', () => {
    for (const name of BUNDLED_PACK_NAMES) {
      expect(bundledPackPath(name), `missing embedded asset for ${name}`).toBeTruthy();
    }
  });

  test('each embedded asset resolves to a readable manifest with the right name', () => {
    for (const name of BUNDLED_PACK_NAMES) {
      const path = bundledPackPath(name)!;
      expect(existsSync(path), `${name}: embedded path does not exist (${path})`).toBe(true);
      const body = readFileSync(path, 'utf-8');
      expect(body, `${name}: manifest does not declare its own name`).toContain(`name: ${name}`);
    }
  });
});
