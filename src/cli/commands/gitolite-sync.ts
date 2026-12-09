import type { BrainEngine } from '../../core/engine.ts';

export async function run(engine: BrainEngine, args: string[]): Promise<void> {
  const { runGitoliteSync } = await import('../../commands/gitolite-sync.ts');
  await runGitoliteSync(engine, args);
}
