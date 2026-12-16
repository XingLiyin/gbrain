import { expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { generalCatalog } from '../src/commands/general-catalog.ts';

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
