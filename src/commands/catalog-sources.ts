/** Deployment-owned catalog routes. No repo or source is chosen by an HTTP caller. */
export interface CatalogSources {
  general?: string;
  legacy?: string;
  coworkers: ReadonlyMap<string, string>;
}

function sourceId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/.test(id) || /^(?:ws-|cap-|default$)/.test(id)) {
    throw new Error('Invalid or reserved catalog source');
  }
  return id;
}

export function catalogSources(env: NodeJS.ProcessEnv = process.env): CatalogSources {
  const general = env.GBRAIN_CATALOG_GENERAL_SOURCE || undefined;
  const legacy = env.GBRAIN_CATALOG_TEAM_SOURCE || undefined;
  const mapping = env.GBRAIN_CATALOG_COWORK_SOURCES || '';
  if ((general && legacy) || (mapping && !general)) throw new Error('Conflicting catalog configuration');
  if (general) sourceId(general);
  if (legacy && legacy !== 'default') sourceId(legacy);
  const coworkers = new Map<string, string>();
  const used = new Set([general]);
  for (const entry of mapping ? mapping.split(',') : []) {
    const [cowork, source, ...extra] = entry.split(':');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(cowork) || !source || extra.length
        || coworkers.has(cowork) || used.has(source)) throw new Error('Invalid or duplicate catalog mapping');
    coworkers.set(cowork, sourceId(source));
    used.add(source);
  }
  return { general, legacy, coworkers };
}

export function catalogGrants(config: CatalogSources, cowork: string): string[] {
  const team = config.coworkers.get(cowork) ?? config.legacy;
  return [...(team ? [team] : []), ...(config.general ? [config.general] : [])];
}

export function catalogRepos(config: CatalogSources): ReadonlyMap<string, string> {
  const repos = new Map<string, string>();
  if (config.general) repos.set('general', config.general);
  for (const [id, source] of config.coworkers) repos.set('cowork/' + id, source);
  return repos;
}
