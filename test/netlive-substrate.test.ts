import { expect, spyOn, test } from 'bun:test';
import { authorizeSubstrateCowork, networkFailure, substrateCA } from '../src/commands/substrate-authorization.ts';

test('Substrate CA fails closed on misconfiguration', () => {
  expect(substrateCA('https://example.invalid', '')).toBeUndefined();
  expect(() => substrateCA('http://example.invalid', '/unused')).toThrow('requires HTTPS');
  expect(() => substrateCA('https://example.invalid', 'missing-netlive-file.pem')).toThrow('readable PEM');
});

test('authorize sends a scoped CA and logs only safe failure data', async () => {
  const log = spyOn(console, 'warn').mockImplementation(() => {});
  let sent: RequestInit | undefined;
  try {
    const fetchImpl = (async (_url, init): Promise<Response> => {
      sent = init;
      throw Object.assign(new Error('Bearer private-token'), { code: 'CERT_HAS_EXPIRED' });
    }) as typeof fetch;
    const output = await authorizeSubstrateCowork('https://example.invalid', 'Bearer private-token',
      'private-cowork', { ca: 'test-bundle', fetchImpl });
    expect(output).toEqual({ status: 503 });
    expect(sent).toMatchObject({ tls: { ca: 'test-bundle', rejectUnauthorized: true }, redirect: 'error' });
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0][0]);
    expect(line).not.toContain('private-');
    expect(line).not.toContain('test-bundle');
    expect(JSON.parse(line)).toMatchObject({ event: 'substrate_authorization', reason: 'tls', status: 503 });
  } finally {
    log.mockRestore();
  }
});

test('transport errors retain safe categories', () => {
  expect(networkFailure({ cause: { code: 'ENOTFOUND' } })).toBe('dns');
  expect(networkFailure({ code: 'ECONNREFUSED' })).toBe('connection');
  expect(networkFailure({ name: 'TimeoutError' })).toBe('timeout');
  expect(networkFailure(new SyntaxError())).toBe('invalid_json');
  expect(networkFailure(new Error('private'))).toBe('request_failed');
});
