// cowork 集成 G2:镜像仓链接形状回归钉板。
//
// 沉淀页建图依赖 #2576 的抽取行为(白名单外斜杠 wikilink 无条件产出直连
// 候选;markdown/裸路径引用接受任意目录形状)。gbrain 对此零改动 —— 本文件
// 钉住这四种形状,上游若回退,这里先红,集成不静默断图。
// 断言意图不可放宽:红项 = cowork 集成的真实缺口,升级处理而非改断言。
import { describe, expect, test } from 'bun:test';
import type { PageType } from '../src/core/types.ts';
import { extractPageLinks, type SlugResolver } from '../src/core/link-extraction.ts';

/** 最小 resolver:basename 按 tail 命中,display-name 解析不参与。 */
function stubResolver(slugs: string[]): SlugResolver {
  return {
    resolve: async () => null,
    resolveBasenameMatches: async (name: string) =>
      slugs.filter(s => s === name || s.endsWith(`/${name}`)),
  };
}

const KNOWN = ['files/docs/notes', 'files/docs/design', 'sessions/2026-08-01-ses-xyz'];

describe('mirror-repo link shapes (cowork spec §3.2)', () => {
  const body = [
    '结论参见 [[files/docs/notes]],沉淀对照 [[sessions/2026-08-01-ses-xyz|上次任务]]。',
    '原文 [notes](files/docs/notes.md);另见 files/docs/design 的推导。',
  ].join('\n');

  test('all four shapes produce candidates for the literal slugs', async () => {
    const { candidates } = await extractPageLinks(
      'sessions/2026-08-03-ses-abc', body, {}, 'session' as PageType,
      stubResolver(KNOWN), {},
    );
    const targets = candidates.map(c => c.targetSlug);
    // ①+③ 白名单外斜杠 wikilink(#2576 直连候选)与同 target 的 markdown
    //      链接:产出候选,且同一 target 去重为一条(一条边一次)。
    expect(candidates.filter(c => c.targetSlug === 'files/docs/notes').length).toBe(1);
    // ② 带显示名的 wikilink
    expect(targets).toContain('sessions/2026-08-01-ses-xyz');
    // ④ 裸路径引用
    expect(targets).toContain('files/docs/design');
  });

  test('markdown link alone produces the candidate', async () => {
    const { candidates } = await extractPageLinks(
      'sessions/2026-08-03-ses-abc', '原文 [notes](files/docs/notes.md)。', {},
      'session' as PageType, stubResolver(KNOWN), {},
    );
    expect(candidates.map(c => c.targetSlug)).toContain('files/docs/notes');
  });

  test('slash wikilink alone produces the candidate (#2576 direct path)', async () => {
    const { candidates } = await extractPageLinks(
      'sessions/2026-08-03-ses-abc', '结论参见 [[files/docs/notes]]。', {},
      'session' as PageType, stubResolver(KNOWN), {},
    );
    expect(candidates.map(c => c.targetSlug)).toContain('files/docs/notes');
  });

  test('self-link on own page is dropped', async () => {
    const { candidates } = await extractPageLinks(
      'files/docs/notes', '本页即 [[files/docs/notes]]', {}, 'workspace-file' as PageType,
      stubResolver(['files/docs/notes']), {},
    );
    expect(candidates.filter(c => c.targetSlug === 'files/docs/notes').length).toBe(0);
  });
});
