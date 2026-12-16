"""Isolated real OpenSSH / Gitolite enrollment test. Only Substrate is stubbed.

Run at the GBrain root with Python 3, Bun, Git, Docker and OpenSSH.
Pass the Netlive deploy/cowork_admin.py path as the first argument.
"""
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace

FIXTURE = """
import express from 'express';
import { mountCoworkEnrollment } from './src/commands/cowork-enrollment.ts';
const app = express();
const { PORT, PUB, ADMIN_SSH } = process.env;
const token = btoa(JSON.stringify({alg:'HS256'})) + '.' +
  btoa(JSON.stringify({surrogate_id:'s-1',exp:Math.floor(Date.now()/1000)+600})).replace(/=+$/,'') + '.fixture';
mountCoworkEnrollment(app, {
  substrateBaseUrl:'https://fixture.invalid', gitPort:Number(PORT), hostLabel:'git@127.0.0.1',
  substrateTLS:{rejectUnauthorized:false},
  adminUrl:'ssh://git@127.0.0.1:'+PORT+'/gitolite-admin', hostKeyPath:PUB,
  gitEnv:{GIT_SSH_COMMAND:ADMIN_SSH},
  fetchImpl:async (url,req) => {
    if (req.tls?.rejectUnauthorized !== false || req.redirect !== 'error') throw Error('missing Substrate options');
    if (req.headers.Authorization !== 'Bearer '+token) return new Response('',{status:401});
    if (url === 'https://fixture.invalid/api/admin/session/me') {
      return Response.json({subject:'operator',isAdmin:true,coworkAdminOf:['network','disabled'],
        coworkViewerOf:['viewer']});
    }
    return new Response(null,{status:404});
  }
});
// Only the standalone client queries domain status. GBrain uses session/me above.
app.get('/api/admin/coworks/:id', (req,res) => {
  if (req.headers.authorization !== 'Bearer '+token) return res.sendStatus(401);
  const coworkId = req.params.id;
  res.json({coworkId, state: coworkId === 'disabled' ? 'disabled' : 'active'});
});
const server = app.listen(0,'127.0.0.1',()=>console.log(JSON.stringify([server.address().port,token])));
"""


def cmd(*args, check=True, **kwargs):
    return subprocess.run(args, check=check, stdout=subprocess.PIPE, text=True, timeout=50, **kwargs)


def test(root, client):
    name = "gb-enroll-" + secrets.token_hex(6)
    key = root / "admin"
    cmd("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key)
    cmd("docker", "run", "--rm", "-d", "--pull=never", "--name", name, "-p", "127.0.0.1::22",
        "--entrypoint", "sleep", os.getenv("GBRAIN_TEST_IMAGE", "gbrain-server:netlive-sync-check"), "300")
    try:
        port = cmd("docker", "port", name, "22/tcp").stdout.strip().split(":")[-1]
        cmd("docker", "cp", str(key)+".pub", name+":/tmp/admin.pub")
        cmd("docker", "exec", name, "bash", "-ec",
            "ssh-keygen -A; chown git:git /tmp/admin.pub; "
            "su - git -c 'git config --global init.defaultBranch master && gitolite setup -pk /tmp/admin.pub "
            "&& git config --global init.defaultBranch main'; "
            "/usr/sbin/sshd")
        host = cmd("docker", "exec", name, "cat", "/etc/ssh/ssh_host_ed25519_key.pub").stdout.strip()
        (root / "host.pub").write_text(host + "\n")
        (root / "known").write_text(f"[127.0.0.1]:{port} {host}\n")
        ssh = shlex.join(["ssh", "-F", "none", "-i", key.as_posix(), "-o", "IdentitiesOnly=yes",
                          "-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=" + (root / "known").as_posix()])
        env = dict(os.environ, GIT_SSH_COMMAND=ssh)
        admin = root/"gitolite-admin"
        base = f"ssh://git@127.0.0.1:{port}/"
        cmd("git","clone",base+"gitolite-admin",admin,env=env)
        shutil.copyfile("deploy/docker/assets/gitolite-seed.conf", admin/"conf/gitolite.conf")
        cmd("git","-c","user.name=fixture","-c","user.email=test@example.org","commit","-am","seed",cwd=admin)
        cmd("git","push","origin","HEAD",cwd=admin,env=env)
        bun = cmd("bun.cmd" if os.name == "nt" else "bun", "-e", "console.log(process.execPath)").stdout.strip()
        server = subprocess.Popen([bun, "-e", FIXTURE],
                                  stdout=subprocess.PIPE, text=True,
                                  env=dict(os.environ, PORT=port, PUB=str(root/"host.pub"), ADMIN_SSH=ssh))
        try:
            http, token = json.loads(server.stdout.readline())
            os.environ["NLC_SUBSTRATE_TOKEN"] = token
            base_url = f"http://127.0.0.1:{http}"
            post = client.client(base_url, None, substrate_url=base_url)
            opts = SimpleNamespace(cowork_id="network", general=False, dir=None, apply=False, pubkey=None)
            home = root/"test home"
            client.grant(opts, post, home)
            assert not home.exists()
            for bad in ("viewer", "disabled", "mismatch"):
                try:
                    post("preview", {"cowork_id":bad})
                except ValueError as exc:
                    assert ("未启用" if bad == "disabled" else "403") in str(exc)
                else:
                    raise AssertionError("unauthorized preview")
            opts.apply=True
            # The SSH admin identity already belongs to another principal.
            opts.pubkey = root/"admin.pub"
            try:
                client.grant(opts, post, home)
            except ValueError as exc:
                assert "409" in str(exc)
            else:
                raise AssertionError("rebound an existing administrator key")
            opts.pubkey = None
            client.grant(opts, post, home)
            checkout=home/"cowork/network"
            assert cmd("git","branch","--show-current",cwd=checkout).stdout.strip()=="main"
            (checkout/"hello.md").write_text("hello")
            cmd("git","add","hello.md",cwd=checkout)
            cmd("git","-c","user.name=fixture","-c","user.email=test@example.org","commit","-m","hello",cwd=checkout)
            cmd("git","push","origin","HEAD:main",cwd=checkout)
            (checkout/"hello.md").write_text("unsaved")
            client.grant(opts, post, home)
            assert (checkout/"hello.md").read_text()=="unsaved"
            opts.dir=root/"custom"
            client.grant(opts, post, home)
            assert (opts.dir/"hello.md").read_text()=="hello"
            cmd("git","pull","--ff-only",cwd=admin,env=env)
            principal=next((admin/"keydir").glob("ckey-*.pub")).stem
            for path in ["testing","gitolite-admin","general","cowork/other","ws/"+principal+"/bad"]:
                assert cmd("git","ls-remote",base+path,cwd=checkout,check=False,stderr=subprocess.PIPE).returncode
            assert cmd("docker","exec",name,"test","!","-e","/home/git/repositories/ws/"+principal+"/bad.git").returncode==0
            os.environ["NLC_SUBSTRATE_TOKEN"] = token
            general_post = client.client(f"http://127.0.0.1:{http}", None, general=True)
            general_opts = SimpleNamespace(general=True, cowork_id=None, dir=None, apply=True, pubkey=None)
            client.grant(general_opts, general_post, home)
            general = home/"general"
            cmd("git","-c","user.name=fixture","-c","user.email=test@example.org","commit","--allow-empty",
                "-m","check access",cwd=general)
            cmd("git","push","origin","HEAD:main",cwd=general)
            cmd("git","pull","--ff-only",cwd=admin,env=env)
            writer = next((admin/"keydir").glob("gkey-*.pub")).stem
            for path in ["testing","gitolite-admin","cowork/network","ws/"+writer+"/bad"]:
                assert cmd("git","ls-remote",base+path,cwd=general,check=False,stderr=subprocess.PIPE).returncode
            assert cmd("git","ls-remote",base+"general",cwd=admin,env=env,check=False,stderr=subprocess.PIPE).returncode
            # Manual operator revocation should deny the next connection without deleting data.
            cmd("git","rm","conf/general.d/"+writer+".conf","keydir/"+writer+".pub",cwd=admin)
            cmd("git","rm","conf/cowork.d/network--"+principal+".conf","keydir/"+principal+".pub",cwd=admin)
            cmd("git","-c","user.name=fixture","-c","user.email=test@example.org","commit","-m","revoke",cwd=admin)
            cmd("git","push","origin","HEAD",cwd=admin,env=env)
            assert cmd("git","ls-remote","origin",cwd=checkout,check=False,stderr=subprocess.PIPE).returncode
            assert cmd("git","ls-remote","origin",cwd=general,check=False,stderr=subprocess.PIPE).returncode
            cmd("docker","exec",name,"test","-d","/home/git/repositories/cowork/network.git")
            print("PASS: roles, conflicting key, SSH clone/push, retry, custom directory, isolation, revocation")
        finally:
            server.terminate()
            server.wait(timeout=10)
    finally:
        cmd("docker", "stop", "-t", "1", name, check=False)


if __name__ == "__main__":
    spec = importlib.util.spec_from_file_location("cowork_admin", sys.argv[1])
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with tempfile.TemporaryDirectory() as folder:
        test(Path(folder).resolve(), module)
