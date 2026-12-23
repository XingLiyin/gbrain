import type { Recipe } from '../types.ts';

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
  setup_hint: 'Set EMBEDDING_PROXY_BASE_URL (including /v1), then select embedding-proxy:<model> and explicitly configure its embedding dimensions.',
};
