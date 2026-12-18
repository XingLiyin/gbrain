import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizeSubstrateCowork, networkFailure, resolveSubstrateTLS, substrateCA } from '../src/commands/substrate-authorization.ts';
import { configuredIdentity } from '../src/commands/substrate-identity.ts';

test('Substrate TLS defaults to bypass and rejects invalid settings', () => {
  const base = 'https://example.invalid';
  expect(resolveSubstrateTLS(base, {})).toEqual({ rejectUnauthorized: false });
  expect(resolveSubstrateTLS(base, { NLC_SUBSTRATE_TLS_VERIFY: 'true' })).toEqual({ rejectUnauthorized: true });
  expect(resolveSubstrateTLS('http://example.invalid', {})).toBeUndefined();
  expect(resolveSubstrateTLS('http://example.invalid', { NLC_SUBSTRATE_TLS_VERIFY: 'false',
    NLC_SUBSTRATE_CA_FILE: '/unused' })).toBeUndefined();
  expect(() => resolveSubstrateTLS(base, { NLC_SUBSTRATE_TLS_VERIFY: 'flase' })).toThrow('must be true or false');
  expect(() => resolveSubstrateTLS(base, { NLC_SUBSTRATE_TLS_VERIFY: 'true',
    NLC_SUBSTRATE_CA_FILE: 'missing-netlive-file.pem' })).toThrow('readable PEM');
});

test('configured identity uses the same TLS setting for service tokens and introspection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'netlive-substrate-'));
  const secretFile = join(dir, 'secret');
  const env = {
    NLC_SUBSTRATE_INTERNAL_URL: 'https://internal.example.invalid',
    NLC_SUBSTRATE_CLIENT_ID: 'gbrain',
    NLC_SUBSTRATE_CLIENT_SECRET_FILE: secretFile,
  };
  const sent: { url: string; init?: RequestInit }[] = [];
  const request = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init?: RequestInit) => {
    sent.push({ url, init });
    if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'service', expires_in: 600 });
    return Response.json({ active: true, user: { subject: 'subject', username: '00123' },
      domains: [{ coworkId: 'cowork', member: true }] });
  }) as typeof fetch);
  try {
    writeFileSync(secretFile, 'fixture');
    for (const verify of [undefined, 'false', 'true']) {
      sent.length = 0;
      const lookup = configuredIdentity({ ...env, NLC_SUBSTRATE_TLS_VERIFY: verify,
        NLC_SUBSTRATE_CA_FILE: verify === 'true' ? '' : join(dir, 'missing-ca.pem') });
      expect(await lookup('user-token', 'subject', 'cowork')).toEqual({ status: 200, username: '00123' });
      expect(sent.map(call => new URL(call.url).pathname)).toEqual(['/api/platform/oauth/token', '/api/internal/auth/introspect']);
      for (const call of sent) {
        expect(call.init).toMatchObject({ tls: { rejectUnauthorized: verify === 'true' }, redirect: 'error' });
      }
    }
  } finally {
    request.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit bypass skips CA loading but preserves redirect and authorization checks', async () => {
  const log = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const base = 'https://example.invalid';
    const tls = resolveSubstrateTLS(base, { NLC_SUBSTRATE_TLS_VERIFY: 'false', NLC_SUBSTRATE_CA_FILE: '/unused' });
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'substrate_tls_verification_disabled' }));
    let sent: RequestInit | undefined;
    const fetchImpl = (async (_url, init) => {
      sent = init;
      return new Response(null, { status: 403 });
    }) as typeof fetch;
    const result = await authorizeSubstrateCowork(base, 'Bearer token', 'cowork', { tls, fetchImpl });
    expect(sent).toMatchObject({ tls: { rejectUnauthorized: false }, redirect: 'error' });
    expect(result).toEqual({ status: 403 });
  } finally {
    log.mockRestore();
  }
});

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
      'private-cowork', { tls: { ca: 'test-bundle', rejectUnauthorized: true }, fetchImpl });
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
