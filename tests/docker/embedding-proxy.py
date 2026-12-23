"""Real HAProxy/Ollama-protocol integration test with a controlled upstream.

Run on Linux with Python 3 and HAProxy 2.6, with no running GBrain or Ollama.
"""

from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import os
import socket
import subprocess
import tempfile
import threading
import time


ASSETS = Path(__file__).resolve().parents[2] / "deploy" / "docker" / "assets"
UPSTREAM_KEY = "upstream-test-key"
PROXY_KEY = "proxy-test-key"
ROLE_HEADER = "X-Embedding-Input-Type"


class Upstream(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.lock = threading.Condition()
        self.arrivals = []
        self.active = 0
        self.peak = 0
        self.gates = {name: threading.Event() for name in ("doc-a", "doc-b", "doc-hold")}

    def wait_for(self, count):
        with self.lock:
            assert self.lock.wait_for(lambda: len(self.arrivals) >= count, timeout=5), self.arrivals


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        upstream = self.server
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        name = body["input"][0]
        with upstream.lock:
            upstream.active += 1
            upstream.peak = max(upstream.peak, upstream.active)
            upstream.arrivals.append((body, self.path, self.headers.get("Authorization"),
                                      self.headers.get(ROLE_HEADER)))
            upstream.lock.notify_all()
        try:
            if name in upstream.gates:
                assert upstream.gates[name].wait(timeout=5), f"timed out waiting for {name}"
            payload = json.dumps({"object": "list", "model": body["model"], "data": [
                {"object": "embedding", "index": i, "embedding": [0.5, 0.5]}
                for i in range(len(body["input"]))
            ]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        finally:
            with upstream.lock:
                upstream.active -= 1
                upstream.lock.notify_all()

    def log_message(self, *_):
        pass


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def post(port, role, name, sent=None, key=PROXY_KEY, inputs=None):
    conn = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}
        if role is not None:
            headers[ROLE_HEADER] = role
        conn.request("POST", "/v1/embeddings", json.dumps({
            "model": "bge-m3", "input": inputs if inputs is not None else [name],
            "encoding_format": "float",
        }), headers)
        if sent:
            sent.set()
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()


def wait_ready(port, process):
    for _ in range(50):
        assert process.poll() is None, "HAProxy failed to start"
        try:
            conn = HTTPConnection("127.0.0.1", port, timeout=1)
            conn.request("GET", "/health")
            response = conn.getresponse()
            response.read()
            conn.close()
            if response.status == 200:
                return
        except OSError:
            pass
        time.sleep(0.1)
    raise AssertionError("HAProxy did not start")


def run():
    upstream = Upstream()
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    port = free_port()
    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ, OLLAMA_BASE_URL=f"http://127.0.0.1:{upstream.server_port}/custom/v1",
                   OLLAMA_API_KEY=UPSTREAM_KEY, EMBEDDING_PROXY_API_KEY=PROXY_KEY,
                   EMBEDDING_PROXY_BIND="127.0.0.1", EMBEDDING_PROXY_PORT=str(port),
                   EMBEDDING_PROXY_MAX_CONCURRENCY="2", EMBEDDING_PROXY_QUEUE_TIMEOUT_MS="1000",
                   EMBEDDING_PROXY_CONFIG_TEMPLATE=str(ASSETS / "embedding-proxy.cfg"),
                   EMBEDDING_PROXY_CONFIG_PATH=str(Path(tmp) / "haproxy.cfg"))
        process = subprocess.Popen(["bash", str(ASSETS / "start-embedding-proxy.sh")], env=env)
        try:
            wait_ready(port, process)
            assert post(port, "query", "unauthorized", key="wrong")[0] == 401
            with ThreadPoolExecutor(max_workers=5) as pool:
                doc_a = pool.submit(post, port, "document", "doc-a")
                doc_b = pool.submit(post, port, "document", "doc-b")
                upstream.wait_for(2)
                doc_sent, query_sent = threading.Event(), threading.Event()
                doc_c = pool.submit(post, port, None, "doc-c", doc_sent)
                assert doc_sent.wait(2)
                query_inputs = ["query-first", "文" * 60000]
                query = pool.submit(post, port, "query", "query-first", query_sent, inputs=query_inputs)
                assert query_sent.wait(2)
                time.sleep(0.1)
                assert len(upstream.arrivals) == 2, upstream.arrivals
                upstream.gates["doc-a"].set()
                upstream.wait_for(3)
                assert upstream.arrivals[2][0]["input"] == query_inputs
                upstream.gates["doc-b"].set()
                for future in (doc_a, doc_b, doc_c, query):
                    status, body = future.result(timeout=5)
                    assert status == 200, (status, body)
                assert upstream.peak == 2
                assert upstream.arrivals[3][0]["input"] == ["doc-c"]

                # Exercise a document larger than HAProxy's default buffer.
                big_inputs = ["large-document", "文" * 60000]
                assert post(port, "document", "large-document", inputs=big_inputs)[0] == 200
                assert upstream.arrivals[4][0]["input"] == big_inputs

                # Saturate both slots and let a third request expire in the queue.
                held1 = pool.submit(post, port, "document", "doc-hold")
                held2 = pool.submit(post, port, "document", "doc-hold")
                upstream.wait_for(7)
                assert post(port, "query", "expired-query")[0] == 503
                disconnected = HTTPConnection("127.0.0.1", port)
                disconnected.request("POST", "/v1/embeddings", json.dumps({
                    "model": "bge-m3", "input": ["cancelled-query"],
                }), {"Content-Type": "application/json", "Authorization": f"Bearer {PROXY_KEY}",
                    ROLE_HEADER: "query"})
                disconnected.close()
                time.sleep(0.1)
                live_sent = threading.Event()
                live = pool.submit(post, port, "query", "live-query", live_sent)
                assert live_sent.wait(2)
                time.sleep(0.1)
                upstream.gates["doc-hold"].set()
                assert held1.result(timeout=5)[0] == held2.result(timeout=5)[0] == 200
                assert live.result(timeout=5)[0] == 200
                assert upstream.arrivals[7][0]["input"] == ["live-query"]

            assert len(upstream.arrivals) == 8
            assert all(path == "/custom/v1/embeddings" and auth == f"Bearer {UPSTREAM_KEY}"
                       for _, path, auth, _ in upstream.arrivals)
            assert all(role is None and "input_type" not in body
                       for body, _, _, role in upstream.arrivals)
            print("Verified HAProxy concurrency, header-based query priority, header removal, queue timeout, cancellation, full body forwarding, path and authentication")
        finally:
            for gate in upstream.gates.values():
                gate.set()
            process.terminate()
            process.wait(timeout=5)
            upstream.shutdown()
            upstream.server_close()


if __name__ == "__main__":
    run()
