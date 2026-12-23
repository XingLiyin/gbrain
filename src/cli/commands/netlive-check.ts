import { networkFailure, requestGrants, resolveSubstrateBaseUrl, resolveSubstrateTLS } from '../../commands/substrate-authorization.ts';
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { createOllamaFetch } from '../../core/ai/ollama-http.ts';

/** Runs in the same binary and as the same user as serve. No DB, JWT or device enrollment. */
export async function run(args: string[]): Promise<void> {
  if (args.length) {
    console.log('Usage: gbrain netlive-check  (checks Substrate and optional Ollama from the environment)');
    if (!['--help', '-h'].includes(args[0])) setCliExitVerdict(2);
    return;
  }
  const report = (service: string, ok: boolean, reason: string, status?: number) => {
    console.log(JSON.stringify({ event: 'netlive_check', service, ok, reason, status }));
    if (!ok) setCliExitVerdict(1);
  };
  let base: string | undefined;
  try { base = resolveSubstrateBaseUrl(); } catch { /* invalid URL */ }
  if (!base) {
    report('substrate', false, 'invalid_or_missing_url');
  } else {
    let configured = false;
    try {
      const tls = resolveSubstrateTLS(base);
      configured = true;
      const response = await requestGrants(base, tls);
      await response.body?.cancel();
      // The real endpoint must challenge an anonymous caller.
      const ok = response.status === 401;
      report('substrate', ok, ok ? 'anonymous_denied' : 'expected_401', response.status);
    } catch (err) {
      const configReason = err instanceof RangeError ? 'invalid_tls_verify' : 'invalid_or_unreadable_ca';
      report('substrate', false, configured ? networkFailure(err) : configReason);
    }
  }

  const ollama = process.env.OLLAMA_BASE_URL?.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const model = process.env.GBRAIN_EMBEDDING_MODEL ?? '';
  const localEmbeddingProxy = model.startsWith('embedding-proxy:') && !process.env.EMBEDDING_PROXY_BASE_URL?.trim();
  if (!model.startsWith('ollama:') && !localEmbeddingProxy) return;
  if (!ollama) return report('ollama', false, 'missing_url');
  try {
    const apiKey = process.env.OLLAMA_API_KEY?.trim();
    const response = await createOllamaFetch()(ollama + '/api/tags', {
      redirect: 'error', signal: AbortSignal.timeout(5000),
      ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return report('ollama', false, 'upstream_http', response.status);
    }
    const body = await response.json() as { models?: { name?: string }[] };
    const expected = model.slice(model.indexOf(':') + 1).replace(/:latest$/, '');
    const ok = Array.isArray(body?.models) && body.models.some(m => typeof m?.name === 'string'
      && m.name.replace(/:latest$/, '') === expected);
    report('ollama', ok, ok ? 'model_found' : 'model_not_found', response.status);
  } catch (err) {
    report('ollama', false, networkFailure(err));
  }
}
