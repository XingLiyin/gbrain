// Bundled schema-pack YAML assets, embedded for `bun build --compile`.
//
// Why this file exists: `defaultPackLocator` used to resolve bundled packs by
// joining `dirname(fileURLToPath(import.meta.url))` with `base/<name>.yaml`.
// That works when running from source, but a compiled binary contains only the
// modules reachable through the import graph — plain `.yaml` files next to the
// source are NOT carried along, so `existsSync` fails, the locator returns
// null, and every bundled pack silently degrades to legacy prefix typing.
// (M0 联调 2026-08-06: cowork 镜像仓在 appliance 上拿到 note/concept 而不是
// pack 定义的 workspace-file/session/state,即此故障。)
//
// Bun resolves `with { type: 'file' }` imports to a path that is valid at
// runtime in both modes — the same mechanism `src/admin-embedded.ts` uses for
// the admin UI assets.
//
// Adding a bundled pack: add the YAML under `base/`, list it in
// `bundled.ts#BUNDLED_PACK_NAMES`, and add an entry here. The
// `schema-pack-embedded.test.ts` guard fails the build if the two lists drift.

// @ts-ignore — `type: 'file'` is Bun ESM, not in lib.d.ts
import P_gbrain_base from './base/gbrain-base.yaml' with { type: 'file' };
// @ts-ignore
import P_gbrain_recommended from './base/gbrain-recommended.yaml' with { type: 'file' };
// @ts-ignore
import P_gbrain_creator from './base/gbrain-creator.yaml' with { type: 'file' };
// @ts-ignore
import P_gbrain_investor from './base/gbrain-investor.yaml' with { type: 'file' };
// @ts-ignore
import P_gbrain_engineer from './base/gbrain-engineer.yaml' with { type: 'file' };
// @ts-ignore
import P_gbrain_everything from './base/gbrain-everything.yaml' with { type: 'file' };
// @ts-ignore
import P_gbrain_base_v2 from './base/gbrain-base-v2.yaml' with { type: 'file' };
// @ts-ignore
import P_cowork_workspace from './base/cowork-workspace.yaml' with { type: 'file' };

/** Bundled pack name → runtime-resolvable path to its YAML. */
export const BUNDLED_PACK_FILES: Readonly<Record<string, string>> = {
  'gbrain-base': P_gbrain_base as unknown as string,
  'gbrain-recommended': P_gbrain_recommended as unknown as string,
  'gbrain-creator': P_gbrain_creator as unknown as string,
  'gbrain-investor': P_gbrain_investor as unknown as string,
  'gbrain-engineer': P_gbrain_engineer as unknown as string,
  'gbrain-everything': P_gbrain_everything as unknown as string,
  'gbrain-base-v2': P_gbrain_base_v2 as unknown as string,
  'cowork-workspace': P_cowork_workspace as unknown as string,
};
