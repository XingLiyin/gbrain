import type { Recipe } from '../types.ts';

/** Adapt the scheduler's embedding request and response to the AI SDK transport. */
const embeddingProxyFetch = (async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  if (typeof init?.body !== 'string') {
    throw new Error('Embedding proxy requires a JSON request body.');
  }
  const { model, input } = JSON.parse(init.body);
  if (typeof model !== 'string' || !Array.isArray(input)) {
    throw new Error('Embedding proxy requires a model and an array of inputs.');
  }
  const headers = new Headers(init.headers);
  headers.delete('content-length');
  const response = await fetch(url, {
    ...init,
    headers,
    body: JSON.stringify({ model, input }),
  });
  if (!response.ok) return response;

  const payload = await response.clone().json().catch(() => null);
  if (!Array.isArray(payload?.data)) return response;

  // The SDK reads embeddings in array order and ignores each item's index.
  const data = [...payload.data].sort((a, b) => a?.index - b?.index);
  if (data.length !== input.length || data.some((item, index) => item?.index !== index)) {
    throw new Error('Embedding proxy returned invalid embedding indices.');
  }

  const tokenCounts = data.map(item => item.tokens);
  const result = { ...payload, data };
  if (tokenCounts.every(tokens => Number.isSafeInteger(tokens) && tokens >= 0)) {
    const tokens = tokenCounts.reduce((sum, count) => sum + count, 0);
    if (Number.isSafeInteger(tokens)) {
      result.usage = { prompt_tokens: tokens, total_tokens: tokens };
    }
  }

  const responseHeaders = new Headers(response.headers);
  responseHeaders.delete('content-length');
  responseHeaders.delete('content-encoding');
  return Response.json(result, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}) as unknown as typeof fetch;

/** An OpenAI-compatible embedding scheduler accepting the X-Embedding-Input-Type header. */
export const embeddingProxy: Recipe = {
  id: 'embedding-proxy',
  name: 'Embedding Proxy',
  tier: 'openai-compat',
  implementation: 'openai-compatible',
  base_url_default: 'http://127.0.0.1:3100/v1',
  auth_env: {
    required: [],
    optional: ['EMBEDDING_PROXY_BASE_URL', 'EMBEDDING_PROXY_API_KEY'],
  },
  touchpoints: {
    embedding: {
      models: [],
      user_provided_models: true,
      default_dims: 0,
      trust_custom_dims: true,
      no_batch_cap: true,
    },
  },
  compat: { fetch: embeddingProxyFetch },
  setup_hint: 'Set EMBEDDING_PROXY_BASE_URL (including /v1), then select embedding-proxy:<model> and explicitly configure its embedding dimensions.',
};
