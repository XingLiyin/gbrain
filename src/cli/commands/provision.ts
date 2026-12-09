import type { BrainEngine } from '../../core/engine.ts';

export async function run(engine: BrainEngine, args: string[]): Promise<void> {
  const { runProvision } = await import('../../commands/provision.ts');
  await runProvision(engine, args);
}
