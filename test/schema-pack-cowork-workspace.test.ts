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

  test('declares the mirror-repo page types with the right gates', () => {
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

    const task = byName.get('task-publication');
    expect(task?.path_prefixes).toContain('tasks/');
    expect(task?.extractable).toBe(true);
    expect(pack.link_types.map(t => t.name)).toEqual(expect.arrayContaining(['cites', 'revises']));

    const state = byName.get('state');
    expect(state?.path_prefixes).toContain('_state');
    expect(state?.extractable).toBe(false);
  });
});

test('workspace task citations and corrections survive DB extraction and graph traversal', async () => {
  const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
  const { parseMarkdown } = await import('../src/core/markdown.ts');
  const { extractStaleFromDB } = await import('../src/commands/extract.ts');
  const engine = new PGLiteEngine();
  try {
    await engine.connect({});
    await engine.initSchema();
    const sourceId = 'ws-test-graph';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
    await engine.setConfig('schema_pack.source.' + sourceId, 'cowork-workspace');
    await engine.setConfig('line_grammar.enabled', 'true');
    const rows = [
      ['sessions/s1', 'session', '**目标更新**\n\n**[[tasks/s1/verify|复核]]**'],
      ['sessions/s2', 'session', '- cites [[sessions/s1]]'],
      ['tasks/s1/count', 'task-publication', '初次盘点'],
      ['tasks/s1/verify', 'task-publication', '- cites [[tasks/s1/count]]\n  依据　复用盘点清单'],
      ['tasks/s2/correct', 'task-publication', '- revises [[tasks/s1/verify]]\n  依据　复核后修正数字'],
    ];
    for (const [slug, type, body] of rows) {
      const markdown = `---\ntitle: Example\n---\n\n<!-- netlive-keeper:relations -->\n## 相关引用\n\n${body}\n<!-- /netlive-keeper:relations -->\n\n# Example\n`;
      const page = parseMarkdown(markdown, slug + '.md', { activePack: loadCoworkPack() });
      expect(page.type).toBe(type);
      await engine.executeRaw(
        'INSERT INTO pages (source_id,slug,type,title,compiled_truth,timeline) VALUES ($1,$2,$3,$2,$4,$5)',
        [sourceId, slug, page.type, page.compiled_truth, page.timeline],
      );
    }
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true,
      includeFrontmatter: false, sourceIdFilter: sourceId, catchUp: true });
    const walk = async (slug: string, direction: 'in' | 'out', linkType?: string) =>
      (await engine.traversePathsDetailed(slug, { sourceId, depth: 1, direction, linkType })).paths;
    expect(await walk('tasks/s1/count', 'in', 'cites')).toContainEqual(expect.objectContaining({ from_slug: 'tasks/s1/verify' }));
    expect(await walk('tasks/s1/verify', 'in', 'revises')).toContainEqual(expect.objectContaining({ from_slug: 'tasks/s2/correct' }));
    expect(await walk('sessions/s1', 'out')).toContainEqual(expect.objectContaining({ to_slug: 'tasks/s1/verify' }));
    expect(await walk('sessions/s2', 'out', 'cites')).toContainEqual(expect.objectContaining({ to_slug: 'sessions/s1' }));
  } finally {
    await engine.disconnect();
  }
}, 120_000);
