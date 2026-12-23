import { afterEach, describe, expect, test } from 'bun:test';
import { configureGateway, embed, embedQuery, isAvailable, resetGateway } from '../../src/core/ai/gateway.ts';
import { getRecipe } from '../../src/core/ai/recipes/index.ts';
import { embedRequestCeilings } from '../../src/core/ai/embed-batch-plan.ts';

afterEach(() => resetGateway());

describe('embedding-proxy provider', () => {
  test('supports only embeddings and requires the configured vector width', () => {
    const recipe = getRecipe('embedding-proxy')!;
    expect(recipe.touchpoints.embedding?.user_provided_models).toBe(true);
    expect(recipe.touchpoints.chat).toBeUndefined();
    configureGateway({ embedding_model: 'embedding-proxy:bge-m3', env: {} });
    expect(isAvailable('embedding')).toBe(false);
    configureGateway({ embedding_model: 'embedding-proxy:bge-m3', embedding_dimensions: 1024, env: {} });
    expect(isAvailable('embedding')).toBe(true);
  });

  test('forwards the query and document roles independently on concurrent HTTP requests', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      requests.push({ url: String(url), body, headers: new Headers(init?.headers) });
      return Response.json({
        object: 'list',
        data: body.input.map((_: string, index: number) => ({
          object: 'embedding', index, embedding: new Array(1024).fill(0.01),
        })),
        model: body.model,
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }) as unknown as typeof fetch;

    try {
      configureGateway({
        embedding_model: 'embedding-proxy:bge-m3',
        embedding_dimensions: 1024,
        base_urls: { 'embedding-proxy': 'https://embedding-proxy.example.test/v1' },
        env: { EMBEDDING_PROXY_API_KEY: 'test-token' },
      });

      const [queryVector, documentVectors] = await Promise.all([
        embedQuery('a query'),
        embed(['first document chunk', 'second document chunk']),
        embed(['a query']),
      ]);

      expect(queryVector.length).toBe(1024);
      expect(documentVectors.map(v => v.length)).toEqual([1024, 1024]);
      expect(requests).toHaveLength(3);
      expect(requests.find(request => request.headers.get('X-Embedding-Input-Type') === 'query')?.body).toMatchObject({
        model: 'bge-m3', input: ['a query'], encoding_format: 'float',
      });
      expect(requests.find(request => request.headers.get('X-Embedding-Input-Type') === 'document' && (request.body.input as string[]).length === 2)?.body).toMatchObject({
        model: 'bge-m3', input: ['first document chunk', 'second document chunk'], encoding_format: 'float',
      });
      expect(requests.find(request => request.headers.get('X-Embedding-Input-Type') === 'document' && (request.body.input as string[]).length === 1)?.body).toMatchObject({
        model: 'bge-m3', input: ['a query'],
      });
      for (const request of requests) {
        expect(request.url).toBe('https://embedding-proxy.example.test/v1/embeddings');
        expect(request.headers.get('authorization')).toBe('Bearer test-token');
        expect(request.body).not.toHaveProperty('input_type');
      }

      // Even a model name with recognized asymmetric dimensions uses only
      // the scheduler header for the retrieval role.
      await embedQuery('another query', { embeddingModel: 'embedding-proxy:voyage-4' });
      expect(requests[3]?.headers.get('X-Embedding-Input-Type')).toBe('query');
      expect(requests[3]?.body).toMatchObject({ model: 'voyage-4', input: ['another query'], dimensions: 1024 });
      expect(requests[3]?.body).not.toHaveProperty('input_type');

      configureGateway({
        embedding_model: 'ollama:bge-m3',
        embedding_dimensions: 1024,
        base_urls: { ollama: 'http://ollama.example.test/v1' },
        env: {},
      });
      await embedQuery('a query');
      expect(requests).toHaveLength(5);
      expect(requests[4]?.url).toBe('http://ollama.example.test/v1/embeddings');
      expect(requests[4]?.headers.has('X-Embedding-Input-Type')).toBe(false);
      expect(requests[4]?.body).not.toHaveProperty('input_type');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('caps document HTTP requests using the default or configured batch size', async () => {
    const requests: Array<{ input: string[]; role: string | null }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body).not.toHaveProperty('input_type');
      requests.push({ input: body.input, role: new Headers(init?.headers).get('X-Embedding-Input-Type') });
      return Response.json({
        object: 'list',
        data: body.input.map((_: string, index: number) => ({
          object: 'embedding', index, embedding: new Array(8).fill(0.01),
        })),
        model: body.model,
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }) as unknown as typeof fetch;

    try {
      const texts = Array.from({ length: 35 }, (_, i) => `chunk ${i}`);
      const model = 'embedding-proxy:bge-m3';
      configureGateway({ embedding_model: model, embedding_dimensions: 8, env: {} });
      expect(await embed(texts)).toHaveLength(35);
      expect(requests.map(r => r.input.length)).toEqual([32, 3]);
      expect(requests.flatMap(r => r.input)).toEqual(texts);
      expect(requests.every(r => r.role === 'document')).toBe(true);
      expect(embedRequestCeilings(texts, model)).toHaveLength(2);

      requests.length = 0;
      const env = { EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE: '7' };
      configureGateway({ embedding_model: model, embedding_dimensions: 8, env });
      expect(await embed(texts, { inputType: 'document' })).toHaveLength(35);
      expect(requests.map(r => r.input.length)).toEqual([7, 7, 7, 7, 7]);
      expect(embedRequestCeilings(texts, model, undefined, { proxyDocumentBatchSize: '7' })).toHaveLength(5);
      await embedQuery('a query');
      expect(requests.at(-1)).toMatchObject({ input: ['a query'], role: 'query' });

      requests.length = 0;
      configureGateway({ embedding_model: model, embedding_dimensions: 8, env: { ...env, GBRAIN_EMBED_MAX_BATCH_TOKENS: '10' } });
      await embed(texts);
      expect(requests.every(r => r.input.length <= 4)).toBe(true);

      requests.length = 0;
      configureGateway({ embedding_model: model, embedding_dimensions: 8, env: { EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE: '0' } });
      await expect(embed(texts)).rejects.toThrow('EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE');
      expect(requests).toHaveLength(0);

      configureGateway({ embedding_model: 'ollama:bge-m3', embedding_dimensions: 8, env });
      await embed(texts);
      expect(requests.map(r => r.input.length)).toEqual([16, 16, 3]);
      expect(requests.every(r => r.role === null)).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
