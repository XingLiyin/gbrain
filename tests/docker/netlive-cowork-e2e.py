"""Run the Netlive appliance contract on an isolated Docker network (no image pulls).

Requires Python 3, Docker, git and OpenSSH. Build the appliance first:
docker build -t gbrain-server:netlive-sync-check -f deploy/docker/Dockerfile .
Set GBRAIN_TEST_POSTGRES_IMAGE to a local Postgres image with pgvector.
Only Substrate is a fixture. Gitolite, Postgres, gbrain
OAuth, MCP, and the indexing process all use their production implementations.
"""

import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import shlex
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

APP = os.getenv("GBRAIN_TEST_IMAGE", "gbrain-server:netlive-sync-check")
PG = os.getenv("GBRAIN_TEST_POSTGRES_IMAGE", "gbrain-pg:18-pgvector")
SUBSTRATE = r"""
use strict;
use IO::Socket::INET;
use JSON::PP;
my $server = IO::Socket::INET->new(LocalPort=>8080, Listen=>16, ReuseAddr=>1) or die;
while (my $c = $server->accept()) {
  my $line = <$c> // '';
  my ($method, $path) = $line =~ m{^(GET|POST) (\S+) HTTP/};
  my $auth = '';
  my $length = 0;
  while (my $h = <$c>) {
    last if $h eq "\r\n";
    $auth = $1 if $h =~ /^Authorization: Bearer (\S+)\s*$/i;
    $length = $1 if $h =~ /^Content-Length: (\d+)\s*$/i;
  }
  my $payload = '';
  read($c, $payload, $length) if $length;
  my ($status, $body) = ('404 Not Found', '');
  if ($method eq 'POST' && $path eq '/substrate/api/platform/oauth/token') {
    if ($payload eq 'grant_type=client_credentials&client_id=gbrain-fixture&client_secret=fixture-secret') {
      $status = '200 OK';
      $body = '{"access_token":"fixture-service-token","expires_in":600}';
    } else {
      $status = '401 Unauthorized';
    }
  } elsif ($method eq 'POST' && $path eq '/substrate/api/internal/auth/introspect') {
    if ($auth ne 'fixture-service-token') {
      $status = '401 Unauthorized';
    } else {
      $status = '200 OK';
      my $token = eval { decode_json($payload)->{userToken} } // '';
      if ($token eq $ENV{ALICE_TOKEN}) {
        $body = '{"active":true,"user":{"subject":"alice","username":"00123"},"domains":[{"coworkId":"alpha","member":true},{"coworkId":"beta","member":true}]}';
      } elsif ($token eq $ENV{BOB_TOKEN}) {
        $body = '{"active":true,"user":{"subject":"bob","username":"00124"},"domains":[{"coworkId":"alpha","member":true}]}';
      } else {
        $body = '{"active":false}';
      }
    }
  } elsif ($method eq 'GET' && $path eq '/substrate/api/me/agents') {
    if ($auth eq $ENV{ALICE_TOKEN} || $auth eq $ENV{BOB_TOKEN}) {
      $status = '200 OK';
      $body = $auth eq $ENV{ALICE_TOKEN}
        ? '[{"agentId":"alpha","version":1},{"agentId":"beta","version":1}]'
        : '[{"agentId":"alpha","version":1}]';
    } else {
      $status = '401 Unauthorized';
    }
  }
  print $c "HTTP/1.1 $status\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ",length($body),"\r\n\r\n",$body;
  close $c;
}
"""


def fixture_token(user, key):
    def b64(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=")

    header = b64(b'{"alg":"HS256","typ":"JWT"}')
    claims = b64(json.dumps({"surrogate_id": user, "exp": int(time.time()) + 3600}).encode())
    signed = header + b"." + claims
    return (signed + b"." + b64(hmac.digest(key, signed, hashlib.sha256))).decode()


def command(args, *, cwd=None, env=None, check=True):
    result = subprocess.run(
        args,
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf8",
        errors="replace",
        timeout=180,
    )
    if check and result.returncode:
        raise RuntimeError(
            f"{args[0]} failed ({result.returncode}): {result.stderr[-1200:]}"
        )
    return result


def docker(*args, check=True):
    return command(["docker", *args], check=check).stdout.strip()


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def request(url, token=None, payload=None, form=False, headers=None):
    hdr = dict(headers or {})
    data = None
    if token:
        hdr["Authorization"] = "Bearer " + token
    if payload is not None:
        data = (urlencode(payload) if form else json.dumps(payload)).encode()
        hdr["Content-Type"] = (
            "application/x-www-form-urlencoded" if form else "application/json"
        )
    try:
        with urlopen(Request(url, data, hdr), timeout=35) as res:
            return res.status, res.read().decode(), res.headers
    except HTTPError as err:
        return err.code, err.read().decode(), err.headers


def ok(response):
    status, body, _ = response
    if status != 200:
        raise AssertionError(f"HTTP {status}: {body[:350]}")
    return json.loads(body)


def issue(base, cfg):
    return request(
        base + "/token",
        payload=dict(
            grant_type="client_credentials",
            client_id=cfg["client_id"],
            client_secret=cfg["client_secret"],
        ),
        form=True,
    )


def read_page(base, token, source):
    hdr = {
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
    }

    def rpc(method, params, rid=None):
        obj = dict(jsonrpc="2.0", method=method, params=params)
        if rid is not None:
            obj["id"] = rid
        status, raw, headers = request(base + "/mcp", token, obj, headers=hdr)
        if status not in (200, 202):
            raise AssertionError(f"MCP {method}: HTTP {status} {raw[:260]}")
        if headers.get("Mcp-Session-Id"):
            hdr["Mcp-Session-Id"] = headers["Mcp-Session-Id"]
        if not raw.strip():
            return {}
        if raw.lstrip().startswith("{"):
            return json.loads(raw)
        return json.loads(
            next(x[6:] for x in raw.splitlines() if x.startswith("data: "))
        )

    rpc(
        "initialize",
        dict(
            protocolVersion="2025-03-26",
            capabilities={},
            clientInfo=dict(name="netlive-package-test", version="1"),
        ),
        1,
    )
    rpc("notifications/initialized", {})
    return rpc(
        "tools/call",
        dict(name="get_page", arguments=dict(slug="files/shared", source_id=source)),
        2,
    )


def verify(root, prefix):
    app, pg, auth = (prefix + "-" + name for name in ("brain", "db", "auth"))
    password = secrets.token_hex(24)
    jwt_key = secrets.token_bytes(32)
    tokens = {user: fixture_token(user, jwt_key) for user in ("alice", "bob")}
    http, ssh = port(), port()
    assert http != ssh
    base = f"http://127.0.0.1:{http}"

    def key(name):
        path = root / name
        command(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(path)])
        return path

    admin = key("admin")
    bootstrap = root / "bootstrap"
    bootstrap.mkdir()
    (bootstrap / "admin.pub").write_bytes(admin.with_suffix(".pub").read_bytes())
    (bootstrap / "substrate-client.secret").write_text("fixture-secret\n", encoding="ascii")

    def launch(name, alias, args):
        return docker(
            "run",
            "-d",
            "--pull=never",
            "--name",
            name,
            "--network",
            prefix,
            "--network-alias",
            alias,
            *args,
        )

    docker("network", "create", prefix)
    try:
        launch(
            pg,
            "db",
            [
                "-e",
                "POSTGRES_DB=gbrain",
                "-e",
                "POSTGRES_USER=gbrain",
                "-e",
                "POSTGRES_PASSWORD=" + password,
                PG,
            ],
        )
        launch(auth, "substrate", ["-e", "ALICE_TOKEN=" + tokens["alice"], "-e", "BOB_TOKEN=" + tokens["bob"],
                                   "--entrypoint", "perl", APP, "-e", SUBSTRATE])
        for _ in range(60):
            if (
                command(
                    ["docker", "exec", pg, "pg_isready", "-U", "gbrain"], check=False
                ).returncode
                == 0
            ):
                break
            time.sleep(1)
        launch(
            app,
            "brain",
            [
                "-p",
                f"127.0.0.1:{http}:3001",
                "-p",
                f"127.0.0.1:{ssh}:22",
                "--mount",
                f"type=bind,source={bootstrap},target=/bootstrap,readonly",
                "-e",
                f"DATABASE_URL=postgres://gbrain:{password}@db:5432/gbrain?sslmode=disable",
                "-e",
                "NLC_SUBSTRATE_BASE_URL=http://substrate:8080/substrate/api/",
                "-e",
                "NLC_SUBSTRATE_INTERNAL_URL=http://substrate:8080/substrate",
                "-e",
                "NLC_SUBSTRATE_CLIENT_ID=gbrain-fixture",
                "-e",
                "NETLIVE_RERANKER_ENABLED=false",
                "-e",
                "GBRAIN_PUBLIC_URL=" + base,
                "-e",
                "GBRAIN_GITOLITE_PUBLIC_HOST=git@127.0.0.1",
                "-e",
                f"GBRAIN_GITOLITE_PUBLIC_PORT={ssh}",
                "-e",
                "GBRAIN_EMBEDDING_DISABLED=true",
                "-e",
                "PULL_SYNC_INTERVAL=5",
                APP,
            ],
        )
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            try:
                if ok(request(base + "/health"))["status"] == "ok":
                    break
            except (OSError, AssertionError):
                pass
            if docker("inspect", "--format", "{{.State.Running}}", app) != "true":
                raise AssertionError("appliance stopped")
            time.sleep(1)
        else:
            raise AssertionError("appliance did not become healthy")
        print("Postgres-backed appliance healthy", flush=True)
        assert '"status":401' in docker("exec", "-u", "gbrain", app, "gbrain", "netlive-check")
        assert "false" in docker("exec", app, "su", "-", "gbrain", "-c", "gbrain config get search.reranker.enabled")

        def provision(user, cowork, path, bearer):
            return request(
                base + "/api/provision",
                tokens.get(bearer, bearer),
                dict(
                    user_id=user,
                    cowork_id=cowork,
                    device_id="pc-test",
                    pubkey=path.with_suffix(".pub").read_text().strip(),
                ),
            )

        def status(user, cowork, ws):
            return request(
                base
                + "/api/provision/workspace-status?"
                + urlencode(dict(cowork_id=cowork, wsid=ws)),
                tokens[user],
            )

        records = []
        for user, cowork, ws in [
            ("alice", "alpha", "local-one"),
            ("alice", "beta", "local-two"),
            ("bob", "alpha", "local-three"),
        ]:
            path = key(ws + "-device")
            cfg = ok(provision(user, cowork, path, user))
            assert (
                cfg["user_id"],
                cfg["cowork_id"],
                cfg["git_port"],
                cfg["git_host"],
            ) == (user, cowork, ssh, "git@127.0.0.1")
            before = cfg
            if not records:
                cfg = ok(provision(user, cowork, path, user))
                assert (
                    cfg["client_id"] == before["client_id"]
                    and cfg["client_secret"] != before["client_secret"]
                )
                assert issue(base, before)[0] in (400, 401)
                assert provision(user, cowork, path, None)[0] == 401
                assert provision("bob", cowork, path, "alice")[0] == 403
                assert provision("bob", "beta", path, "bob")[0] == 403
                assert provision(user, cowork, path, "unknown")[0] == 401
            known = root / (ws + ".hosts")
            known.write_text(f"[127.0.0.1]:{ssh} " + cfg["server_host_key"] + "\n")
            env = dict(
                os.environ,
                GIT_SSH_COMMAND=f"ssh -p {ssh} -i {shlex.quote(path.as_posix())} -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile={shlex.quote(known.as_posix())}",
            )
            folder = root / ws
            folder.mkdir()

            def git(*args, check=True):
                return command(["git", *args], cwd=folder, env=env, check=check)

            git("init", "-q", "-b", "main")
            (folder / "files").mkdir()
            marker = "cowork-evidence-" + secrets.token_hex(8)
            (folder / "files/shared.md").write_text(
                "---\ntitle: Shared\ntype: note\n---\n\n" + marker + "\n",
                encoding="utf8",
            )
            (folder / "gbrain.yml").write_text(
                "schema: cowork-workspace\n", encoding="utf8"
            )
            git("add", ".")
            git(
                "-c",
                "user.name=Cowork Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "-qm",
                "Seed workspace",
            )
            remote = f"{cfg['git_host']}:ws/{cfg['slug']}/{ws}"
            git("push", remote, "HEAD:refs/heads/main")
            head = git("rev-parse", "HEAD").stdout.strip()
            records.append((user, cowork, ws, cfg, remote, env, folder, marker, head))
        assert len({r[3]["slug"] for r in records}) == 3
        print(
            "Opened three isolated identities; rotated device credentials; pushed three SSH repositories",
            flush=True,
        )
        for user, cowork, ws, cfg, remote, env, folder, marker, head in records:
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline:
                if ok(status(user, cowork, ws))["indexed_commit"] == head:
                    break
                time.sleep(2)
            else:
                raise AssertionError("index cursor did not reach " + ws)
            token = ok(issue(base, cfg))["access_token"]
            own = read_page(base, token, "ws-" + cfg["slug"] + "-" + ws)
            assert not own.get("error") and not own["result"].get("isError"), str(own)[
                :450
            ]
            assert marker in json.dumps(own), str(own)[:450]
            for other in records:
                if ws == other[2]:
                    continue
                source = "ws-" + other[3]["slug"] + "-" + other[2]
                foreign = read_page(base, token, source)
                assert foreign.get("error") or foreign.get("result", {}).get(
                    "isError"
                ), str(foreign)[:400]
                assert other[7] not in json.dumps(foreign)
                assert ok(status(user, cowork, other[2]))["indexed_commit"] is None
                for args in (
                    ["ls-remote", other[4]],
                    ["push", other[4], "HEAD:refs/heads/cross-scope-check"],
                ):
                    assert (
                        command(
                            ["git", *args], cwd=folder, env=env, check=False
                        ).returncode
                        != 0
                    )
        assert status("bob", "beta", "local-two")[0] == 403
        listed = json.loads(
            docker(
                "exec",
                app,
                "su",
                "-",
                "gbrain",
                "-c",
                "gbrain provision list " + records[0][3]["slug"] + " --json",
            )
        )
        assert {d["device_id"] for d in listed["devices"]} == {"pc-test"}
        pack = json.loads(
            docker(
                "exec",
                app,
                "su",
                "-",
                "gbrain",
                "-c",
                "gbrain schema show cowork-workspace --json",
            )
        )
        assert pack["name"] == "cowork-workspace"
        docker("stop", "-t", "1", auth)
        assert provision("alice", "alpha", path, "alice")[0] == 503
        assert status("alice", "alpha", "local-one")[0] == 503
        check = command(["docker", "exec", "-u", "gbrain", app, "gbrain", "netlive-check"], check=False)
        assert check.returncode != 0 and '"ok":false' in check.stdout
        logs = command(["docker", "logs", app])
        output = logs.stdout + logs.stderr
        assert not any(token in output for token in tokens.values())
        events = [json.loads(line) for line in output.splitlines() if line.startswith('{"event":"')]
        for operation in ("provision", "workspace_status"):
            assert any(row.get("operation") == operation and row.get("status") == 503 for row in events)
        assert any(row["event"] == "substrate_authorization" and row.get("status") == 503
                   and row.get("reason") in {"dns", "connection", "timeout"} for row in events)
        print(
            "Index SHA, MCP content, foreign MCP reads, workspace status, and foreign Git reads/writes verified",
            flush=True,
        )
    except BaseException:
        logs = command(["docker", "logs", "--tail", "60", app], check=False)
        print(
            (logs.stdout + logs.stderr).replace(password, "[redacted]")[-5500:],
            flush=True,
        )
        raise
    finally:
        for name in (app, auth, pg):
            docker("rm", "-fv", name, check=False)
        docker("network", "rm", prefix, check=False)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="gbrain-cowork-e2e-") as tmp:
        verify(Path(tmp), "cowork-e2e-" + secrets.token_hex(5))
