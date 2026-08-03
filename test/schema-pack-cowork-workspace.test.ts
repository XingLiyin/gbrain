// cowork 集成 G1:捆绑 cowork-workspace pack 的形状钉板。
// 镜像仓(files/ 镜像页、sessions/ 沉淀页、_state 现状页)靠它获得
// type 推断与 extract_facts 的 type 门;仓内 gbrain.yml 一行
// `schema: cowork-workspace`(决议链第 5 层)即激活。
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isBundledPackName } from '../src/core/schema-pack/bundled.ts';
import { loadPackFromFile } from '../src/core/schema-pack/loader.ts';

// 直接按 bundled 目录定位(不经 schema.ts 的 packPathByName —— 该 helper
// 的 URL-pathname 解析在 Windows 本地有预存怪癖,见 schema-packpath.test.ts)。
const PACK_PATH = join(
  import.meta.dir, '..', 'src', 'core', 'schema-pack', 'base', 'cowork-workspace.yaml',
);

function loadCoworkPack() {
  expect(existsSync(PACK_PATH)).toBe(true);
  return loadPackFromFile(PACK_PATH);
}

describe('cowork-workspace bundled pack', () => {
  test('is a registered bundled pack name', () => {
    expect(isBundledPackName('cowork-workspace')).toBe(true);
  });

  test('manifest validates and extends gbrain-base', () => {
    const pack = loadCoworkPack();
    expect(pack.name).toBe('cowork-workspace');
    expect(pack.extends).toBe('gbrain-base');
  });

  test('declares the three mirror-repo page types with the right gates', () => {
    const pack = loadCoworkPack();
    const byName = new Map(pack.page_types.map(t => [t.name, t]));

    const workspaceFile = byName.get('workspace-file');
    expect(workspaceFile?.path_prefixes).toContain('files/');
    // files/ 镜像页是原始知识,不进 extract_facts 的 type 门。
    expect(workspaceFile?.extractable).toBe(false);

    const session = byName.get('session');
    expect(session?.path_prefixes).toContain('sessions/');
    // 沉淀页带 facts fence,必须 extractable 才能落 facts 表。
    expect(session?.extractable).toBe(true);

    const state = byName.get('state');
    expect(state?.path_prefixes).toContain('_state');
    expect(state?.extractable).toBe(false);
  });
});
