/** Static SSH enrollment. Substrate is consulted at enrollment, not on Git traffic. */
import { createHash, randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express, { type Express } from 'express';
import rateLimit from 'express-rate-limit';
import { acceptedTokenSubject } from './substrate-authorization.ts';
import type { ProvisionRouteDeps } from './provision-endpoint.ts';

type Options = Pick<ProvisionRouteDeps, 'substrateBaseUrl' | 'substrateCA' | 'fetchImpl' | 'adminUrl'
  | 'gitEnv' | 'hostLabel' | 'gitPort' | 'hostKeyPath' | 'rateLimit'>;
type Enrollment = { subject: string; cowork: string; pubkey: string; expires: number };
const execute = promisify(execFile);
const namespace = 'gbrain-cowork';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

class Denied extends Error {
  constructor(readonly status: number) { super('enrollment denied'); }
}

function ed25519(value: unknown): string {
  if (typeof value !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(value)) throw new Denied(400);
  const bytes = Buffer.from(value.slice(12), 'base64');
  if (bytes.length !== 51 || bytes.subarray(0, 19).toString('hex') !== '0000000b7373682d6564323535313900000020') {
    throw new Denied(400);
  }
  return value;
}

async function admin(deps: Options, cowork: string, auth?: string): Promise<string> {
  const token = /^Bearer ([^\s,]+)$/i.exec(auth ?? '')?.[1];
  if (!token) throw new Denied(401);
  const response = await (deps.fetchImpl ?? fetch)(deps.substrateBaseUrl + '/api/admin/coworks/' + cowork, {
    headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000), redirect: 'error',
    ...(deps.substrateCA ? { tls: { ca: deps.substrateCA, rejectUnauthorized: true } } : {}),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Denied(response.status === 401 ? 401 : [403, 404].includes(response.status) ? 403 : 503);
  }
  const domain = await response.json() as Record<string, unknown>;
  if (domain?.coworkId !== cowork || domain.state !== 'active' || domain.domainRole !== 'ADMIN') {
    throw new Denied(403);
  }
  const subject = acceptedTokenSubject(token);
  if (!subject) throw new Denied(401);
  return subject;
}

function verify(dir: string, pubkey: string, challenge: string, signature: unknown) {
  if (typeof signature !== 'string' || signature.length > 2048) throw new Denied(400);
  const allowed = join(dir, 'allowed');
  const sig = join(dir, 'signature');
  writeFileSync(allowed, 'applicant ' + pubkey + '\n');
  writeFileSync(sig, signature);
  try {
    execFileSync('ssh-keygen', ['-Y', 'verify', '-f', allowed, '-I', 'applicant', '-n', namespace, '-s', sig],
      { input: challenge, timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch { throw new Denied(403); }
}

// One file per grant. A concurrent admin push fails fast-forward checks, never overwrites another writer.
async function publish(dir: string, deps: Options, entry: Enrollment, auth: string) {
  const { subject, cowork, pubkey } = entry;
  const principal = 'ckey-' + hash(subject + '\0' + pubkey).slice(0, 32);
  const work = join(dir, 'admin');
  const git = (args: string[], cwd = work) => execute('git', args, {
    cwd, timeout: 15000, env: { ...process.env, ...deps.gitEnv, GIT_TERMINAL_PROMPT: '0' },
  });
  await git(['clone', '--quiet', '--depth=1', '--', deps.adminUrl, work], dir);
  const seed = readFileSync(join(work, 'conf', 'gitolite.conf'), 'utf8');
  if (!seed.includes('include "cowork.d/*.conf"') || !seed.includes('option deny-rules = 1')) {
    throw new Denied(503);
  }
  const filename = principal + '.pub';
  const keydir = join(work, 'keydir');
  // Never rebind a personal, service or another user's key to a new principal.
  for (const name of readdirSync(keydir, { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith('.pub')) continue;
    const key = readFileSync(join(keydir, name), 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
    if ((key === pubkey) !== (name === filename)) throw new Denied(409);
  }
  const conf = 'conf/cowork.d/' + cowork + '--' + principal + '.conf';
  const content = '@cowork-keys = ' + principal + '\nrepo cowork/' + cowork + '\n    RW = ' + principal + '\n';
  const keyFile = 'keydir/' + filename;
  mkdirSync(join(work, 'conf', 'cowork.d'), {recursive: true});
  if (existsSync(join(work, conf)) && readFileSync(join(work, conf), 'utf8').replaceAll('\r\n', '\n') !== content) {
    throw new Denied(409);
  }
  // Check again just before making the grant, including on retry.
  if (await admin(deps, cowork, auth) !== subject || Date.now() >= entry.expires) throw new Denied(403);
  if (!existsSync(join(work, keyFile))) writeFileSync(join(work, keyFile), pubkey + '\n', {flag:'wx'});
  if (!existsSync(join(work, conf))) writeFileSync(join(work, conf), content, {flag:'wx'});
  await git(['add', '--', keyFile, conf]);
  if ((await git(['diff', '--cached', '--name-only'])).stdout.trim()) {
    await git(['-c', 'user.email=gbrain@localhost', '-c', 'user.name=gbrain-enrollment',
      'commit', '-qm', 'grant cowork/' + cowork + ' to ' + principal]);
    await git(['push', '--quiet', 'origin', 'HEAD']);
  }
  return principal;
}

export function mountCoworkEnrollment(app: Express, deps: Options) {
  const pending = new Map<string, Enrollment>();
  const limit = rateLimit({windowMs: deps.rateLimit?.windowMs ?? 900000, max: deps.rateLimit?.max ?? 50,
    standardHeaders: true, legacyHeaders: false});
  app.post('/api/provision/cowork/:action', limit, express.json({limit: '8kb'}), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const cowork = req.body?.cowork_id;
      const action = req.params.action;
      if (typeof cowork !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(cowork)
          || !['preview','challenge','grant'].includes(action)) throw new Denied(400);
      const auth = req.headers.authorization;
      const subject = await admin(deps, cowork, auth);
      const info = { repository: 'cowork/' + cowork, git_host: deps.hostLabel, git_port: deps.gitPort,
        server_host_key: ed25519(readFileSync(deps.hostKeyPath!, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')) };
      if (action === 'preview') { res.json(info); return; }
      const pubkey = ed25519(req.body.pubkey);
      for (const [id, entry] of pending) if (entry.expires <= Date.now()) pending.delete(id);
      if (action === 'challenge') {
        if (pending.size >= 512) throw new Denied(429);
        const challenge = randomBytes(32).toString('hex');
        pending.set(challenge, { subject, cowork, pubkey, expires: Date.now() + 120000 });
        res.json({challenge});
        return;
      }
      const challenge = req.body.challenge;
      const entry = pending.get(challenge);
      if (!entry || entry.subject !== subject || entry.cowork !== cowork || entry.pubkey !== pubkey) {
        throw new Denied(403);
      }
      pending.delete(challenge);
      const tmp = mkdtempSync(join(tmpdir(), 'gbrain-cowork-'));
      try {
        verify(tmp, pubkey, challenge, req.body.signature);
        const principal = await publish(tmp, deps, entry, auth!);
        res.json({...info, principal});
      } finally {
        rmSync(tmp, {recursive:true, force:true});
      }
    } catch (e) {
      const status = e instanceof Denied ? e.status : 503;
      console.warn(JSON.stringify({event: 'cowork_enrollment_failed', status}));
      if (!res.headersSent) res.status(status).json({error: 'cowork_enrollment_failed'});
    }
  });
}
