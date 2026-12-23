#!/bin/bash
# Run inside a disposable Netlive appliance as gbrain with --network none.
set -euo pipefail
work=$(mktemp -d)
cd "$work"
trap 'if [[ -n "${server:-}" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi; cd /; rm -rf "$work"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=test-ca \
  -addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=example.invalid -keyout server.key -out server.csr 2>/dev/null
echo 'subjectAltName=IP:127.0.0.1,DNS:example.invalid' > san
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 \
  -extfile san -out server.crt 2>/dev/null
mkdir -p substrate/api/me
printf 'HTTP/1.0 401 Unauthorized\r\nContent-Length: 0\r\n\r\n' > substrate/api/me/agents
mkdir -p api
printf 'HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"models":[{"name":"fixture"}]}' > api/tags
openssl s_server -4 -accept 127.0.0.1:8443 -quiet -HTTP -cert server.crt -key server.key >server.log 2>&1 &
server=$!
sleep 1
export NLC_SUBSTRATE_BASE_URL=https://127.0.0.1:8443/substrate/api/
expect_failure() {
  if gbrain netlive-check >check.log; then echo "unexpected success"; exit 1; fi
  cat check.log
  grep -q "$1" check.log
}
# Unconfigured Netlive deployments accept internal certificates by default.
gbrain netlive-check | grep '"status":401'
export NLC_SUBSTRATE_TLS_VERIFY=true
expect_failure '"reason":"tls"'
export NLC_SUBSTRATE_CA_FILE="$work/ca.crt"
gbrain netlive-check | grep '"status":401'
NLC_SUBSTRATE_CA_FILE="$work/server.key" expect_failure invalid_or_unreadable_ca
NLC_SUBSTRATE_BASE_URL=https://localhost:8443/substrate expect_failure '"reason":"tls"'
NLC_SUBSTRATE_TLS_VERIFY=typo expect_failure invalid_tls_verify
export NLC_SUBSTRATE_TLS_VERIFY=false NLC_SUBSTRATE_CA_FILE="$work/missing.crt"
export NLC_SUBSTRATE_BASE_URL=https://localhost:8443/substrate
gbrain netlive-check 2>warning.log | grep '"status":401'
grep -q 'substrate_tls_verification_disabled' warning.log
export OLLAMA_BASE_URL=https://localhost:8443 GBRAIN_EMBEDDING_MODEL=ollama:fixture
gbrain netlive-check | grep '"service":"ollama","ok":true'
OLLAMA_TLS_VERIFY=true \
  expect_failure '"service":"ollama","ok":false,"reason":"tls"'
GBRAIN_EMBEDDING_MODEL=embedding-proxy:fixture EMBEDDING_PROXY_BASE_URL= gbrain netlive-check | grep '"service":"ollama","ok":true'
grep -q '"service":"substrate","ok":true' check.log
echo 'Verified default Substrate and Ollama bypass and explicit strict TLS'
