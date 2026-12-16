import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import { mountCoworkEnrollment } from '../src/commands/cowork-enrollment.ts';

const encode = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url');
const domainToken = [encode({alg: 'HS256'}), encode({surrogate_id: 'domain', exp: Math.floor(Date.now()/1000) + 300}), 'fixture'].join('.');

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'general-enroll-'));
  const key = join(root, 'key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', key]);
  const pubkey = readFileSync(key + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  const state = { subject: 'operator', isAdmin: true as unknown, checks: 0, withdrawAt: Infinity,
    domainSubject: 'user-id', domains: ['general', 'dev', 'disabled'] as unknown,
    active: ['general', 'dev'] as unknown, domainChecks: 0, disableAt: Infinity };
  const substrate = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req) {
      const token = req.headers.get('authorization');
      const path = new URL(req.url).pathname;
      if (path !== '/api/admin/session/me') return new Response(null, {status: 404});
      if (token === 'Bearer ' + domainToken || token === 'Bearer domain-session') {
        state.domainChecks++;
        return Response.json({
          subject: state.domainSubject, isAdmin: false, consoleAccess: true,
          coworkAdminOf: state.domains, activeCoworkAdminOf: state.domainChecks < state.disableAt ? state.active : [],
          coworkViewerOf: ['viewer'], coworkAccessOf: ['viewer', 'dev'], teamAdminOf: ['other'],
        });
      }
      if (token !== 'Bearer opaque-session') return new Response(null, {status: 401});
      state.checks++;
      return Response.json({subject: state.subject, isAdmin: state.checks < state.withdrawAt && state.isAdmin});
    },
  });
  const bare = join(root, 'gitolite-admin.git');
  const app = express();
  mountCoworkEnrollment(app, {
    substrateBaseUrl: 'http://127.0.0.1:' + substrate.port, adminUrl: bare,
    hostLabel: 'git@example.org', gitPort: 2222, hostKeyPath: key + '.pub',
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const post = (action: string, body: object = {}, token = 'opaque-session', scope = 'general') =>
    fetch('http://127.0.0.1:' + address.port + '/api/provision/' + scope + '/' + action, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  async function proof(namespace = 'gbrain-general', cowork?: string) {
    const res = cowork ? await post('challenge', {pubkey, cowork_id: cowork}, domainToken, 'cowork')
      : await post('challenge', {pubkey});
    expect(res.status).toBe(200);
    const { challenge } = await res.json() as { challenge: string };
    const signature = execFileSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', namespace],
      {input: challenge, encoding: 'utf8'}).replaceAll('\r\n', '\n');
    return {pubkey, challenge, signature};
  }
  const git = (...args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
  function seed() {
    git('init', '--quiet', '--bare', '-b', 'master', bare);
    git('init', '--quiet', '-b', 'master', 'seed');
    mkdirSync(join(root, 'seed', 'conf'));
    mkdirSync(join(root, 'seed', 'keydir'));
    copyFileSync('deploy/docker/assets/gitolite-seed.conf', join(root, 'seed', 'conf', 'gitolite.conf'));
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', join(root, 'admin')]);
    copyFileSync(join(root, 'admin.pub'), join(root, 'seed', 'keydir', 'admin.pub'));
    git('-C', 'seed', 'add', '.');
    git('-C', 'seed', '-c', 'user.name=test', '-c', 'user.email=t@example.org', 'commit', '-qm', 'seed');
    git('-C', 'seed', 'push', '--quiet', bare, 'HEAD');
  }
  return { state, post, proof, seed, pubkey, show: (path: string) => git('-C', bare, 'show', path),
    close() {
      server.close();
      substrate.stop(true);
      rmSync(root, {recursive: true, force: true});
    },
  };
}

test('general requires a confirmed system role, with no caller-selected target or inferred domain permission', async () => {
  const f = await fixture();
  try {
    expect((await f.post('preview', {}, 'expired')).status).toBe(401);
    expect((await f.post('preview', {}, domainToken)).status).toBe(403);
    expect((await f.post('preview', {cowork_id: 'general'})).status).toBe(400);
    expect((await f.post('preview', {repository: 'gitolite-admin'})).status).toBe(400);
    expect(await (await f.post('preview', {cowork_id: 'general'}, domainToken, 'cowork')).json())
      .toMatchObject({repository: 'cowork/general'});
    expect(await (await f.post('preview')).json()).toMatchObject({repository: 'general'});
    f.state.isAdmin = 'true';
    expect((await f.post('preview')).status).toBe(403);
    f.state.isAdmin = true;
    f.state.subject = ' ';
    expect((await f.post('challenge', {pubkey: f.pubkey})).status).toBe(403);
  } finally { f.close(); }
}, 30_000);

test('domain grants require explicit active administration of the exact Cowork in session/me', async () => {
  const f = await fixture();
  try {
    const preview = (cowork_id: string, token = 'domain-session') => f.post('preview', {cowork_id}, token, 'cowork');
    expect((await preview('dev')).status).toBe(200);
    expect((await preview('dev', 'opaque-session')).status).toBe(403);
    expect((await preview('dev', 'expired')).status).toBe(401);
    for (const id of ['viewer', 'disabled', 'other', 'de']) expect((await preview(id)).status).toBe(403);
    f.state.domains = 'dev';
    expect((await preview('dev')).status).toBe(403);
    f.state.domains = [];
    expect((await preview('dev')).status).toBe(403);
    f.state.domains = ['dev'];
    f.state.active = undefined;
    expect((await preview('dev')).status).toBe(403);
  } finally { f.close(); }
}, 30_000);

test('domain grants recheck session identity and activation and keep the existing ckey name', async () => {
  const f = await fixture();
  try {
    f.seed();
    const before = f.show('-s');
    const issue = () => f.proof('gbrain-cowork', 'dev');
    const grant = (proof: object) => f.post('grant', {...proof, cowork_id: 'dev'}, domainToken, 'cowork');
    const proof = await issue();
    f.state.domainSubject = 'someone-else';
    expect((await grant(proof)).status).toBe(403);
    f.state.domainSubject = 'user-id';
    f.state.disableAt = f.state.domainChecks + 2;
    expect((await grant(proof)).status).toBe(403);
    expect(f.show('-s')).toBe(before);
    f.state.disableAt = Infinity;
    const principal = 'ckey-' + createHash('sha256').update('domain\0' + f.pubkey).digest('hex').slice(0, 32);
    expect(await (await grant(await issue())).json()).toMatchObject({repository: 'cowork/dev', principal});
    const after = f.show('-s');
    expect((await grant(await issue())).status).toBe(200);
    expect(f.show('-s')).toBe(after);
    expect(f.show('HEAD:conf/cowork.d/dev--' + principal + '.conf')).toContain('repo cowork/dev');
  } finally { f.close(); }
}, 90_000);

test('one-use proof is bound to general, the verified subject and the dedicated SSH namespace', async () => {
  const f = await fixture();
  try {
    const proof = await f.proof();
    f.state.subject = 'other';
    expect((await f.post('grant', proof)).status).toBe(403);
    f.state.subject = 'operator';
    expect((await f.post('grant', {...proof, cowork_id: 'general'}, domainToken, 'cowork')).status).toBe(403);
    expect((await f.post('grant', await f.proof('gbrain-cowork'))).status).toBe(403);
    expect((await f.post('grant', {...proof, signature: 'invalid'})).status).toBe(403);
    expect((await f.post('grant', proof)).status).toBe(403);
  } finally { f.close(); }
}, 30_000);

test('rechecks immediately before writing, restricts the grant to general, and retries without extra commits', async () => {
  const f = await fixture();
  try {
    f.seed();
    const initial = f.show('HEAD:conf/gitolite.conf');
    expect(initial).not.toMatch(/repo general\s+RW\s*=\s*admin/);
    const before = f.show('-s');
    const proof = await f.proof();
    f.state.withdrawAt = f.state.checks + 2;
    expect((await f.post('grant', proof)).status).toBe(403);
    expect(f.show('-s')).toBe(before);
    f.state.withdrawAt = Infinity;
    const result = await f.post('grant', await f.proof());
    expect(result.status).toBe(200);
    const {principal} = await result.json() as {principal: string};
    expect(principal).toMatch(/^gkey-[a-f0-9]{32}$/);
    expect(f.show('HEAD:conf/general.d/' + principal + '.conf').replaceAll('\r\n', '\n'))
      .toBe('@general-keys = ' + principal + '\nrepo general\n    RW = ' + principal);
    expect(f.show('HEAD:keydir/' + principal + '.pub')).toBe(f.pubkey);
    expect(f.show('HEAD:conf/gitolite.conf')).toBe(initial);
    const after = f.show('-s');
    expect((await f.post('grant', await f.proof())).status).toBe(200);
    expect(f.show('-s')).toBe(after);
    f.state.subject = 'another-admin';
    expect((await f.post('grant', await f.proof())).status).toBe(409);
  } finally { f.close(); }
}, 90_000);
