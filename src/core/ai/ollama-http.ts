/** TLS policy for the explicitly configured Ollama provider. */
export function createOllamaFetch(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: typeof fetch,
): typeof fetch {
  const verify = env.OLLAMA_TLS_VERIFY?.trim() || 'false';
  if (verify !== 'true' && verify !== 'false') {
    throw new RangeError('OLLAMA_TLS_VERIFY must be true or false');
  }
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return (fetchImpl ?? fetch)(input, /^https:/i.test(url)
      ? { ...init, tls: { rejectUnauthorized: verify === 'true' } }
      : init);
  }) as typeof fetch;
}
