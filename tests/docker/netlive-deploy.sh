#!/bin/bash
# Exercise Linux shell orchestration without daemon access or real host changes.
set -euo pipefail
cd "$(dirname "$0")/../../deploy/docker"
bash -n deploy.sh
bash -n assets/entrypoint.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp deploy.sh .env.example "$work"
cp compose.netlive.yaml "$work/compose.yaml"
cd "$work"
mkdir hostkeys bootstrap
ssh-keygen -q -t ed25519 -N '' -f hostkeys/ssh_host_ed25519_key
cp hostkeys/ssh_host_ed25519_key.pub bootstrap/admin.pub
echo fixture >bootstrap/substrate-client.secret
chmod 0700 bootstrap
chmod 0644 bootstrap/substrate-client.secret
check_bootstrap() {
  if [[ "$OSTYPE" == linux* ]]; then
    [[ $(stat -c %a bootstrap) == 711 ]]
    [[ $(stat -c %a bootstrap/substrate-client.secret) == 600 ]]
  fi
}
cat >docker <<'DOCKER'
#!/bin/bash
set -eu
printf '%s\n' "$*" >> calls
case "$1 ${2:-}" in
  'container inspect') [[ -f foreign ]] && echo /foreign || exit 1 ;;
  'network inspect') exit 1 ;;
  'network create') echo test-network ;;
  'info -f') echo "$PWD" ;;
  'inspect -f') echo healthy ;;
  'run --rm')
    if [[ "$*" == *netlive-check* ]]; then
      [[ "$NLC_SUBSTRATE_TLS_VERIFY" == "${EXPECTED_VERIFY:-false}" ]] || exit 1
      [[ "$OLLAMA_TLS_VERIFY" == "${EXPECTED_OLLAMA_VERIFY:-false}" ]] || exit 1
      [[ "$NLC_SUBSTRATE_BASE_URL" == https://netlive.example.org/substrate && ! -e offline ]] || exit 1
    fi ;;
esac
exit 0
DOCKER
chmod +x docker
export PATH="$work:$PATH"
sed 's/^GBRAIN_DNS_1=.*/GBRAIN_DNS_1=10.0.0.1/;s/^GBRAIN_DNS_2=.*/GBRAIN_DNS_2=10.0.0.2/;s/$/\r/' .env.example > .env
printf 'POSTGRES_PASSWORD=testsecret\r\n' >> .env
echo fixture >images.tar
sha256sum images.tar >SHA256SUMS
bash deploy.sh check
if [[ "$OSTYPE" == linux* ]]; then
  [[ $(stat -c %a bootstrap) == 700 ]]
fi
grep -q -- '--network test-network' calls
grep -q 'network rm test-network' calls
[[ ! -e data ]]
bash deploy.sh install
check_bootstrap
[[ ! -e bootstrap/cowork-ssh.enabled ]]
grep -q 'load -i images.tar' calls
grep -q 'chown postgres:postgres' calls
[[ $(grep -c -- '--dns 10.0.0.1 --dns 10.0.0.2' calls) -ge 3 ]]
grep -q -- '--network-alias db' calls
grep -q -- '-e NLC_SUBSTRATE_CA_FILE' calls
grep -q -- '-e NLC_SUBSTRATE_INTERNAL_URL -e NLC_SUBSTRATE_CLIENT_ID' calls
[[ $(grep -c -- '-e NLC_SUBSTRATE_TLS_VERIFY' calls) -ge 3 ]]
[[ $(grep -c -- '-e OLLAMA_TLS_VERIFY' calls) -ge 3 ]]
sed -i 's/^OLLAMA_TLS_VERIFY=.*/OLLAMA_TLS_VERIFY=true/' .env
EXPECTED_OLLAMA_VERIFY=true bash deploy.sh check
sed -i 's/^OLLAMA_TLS_VERIFY=.*/OLLAMA_TLS_VERIFY=typo/' .env
if bash deploy.sh check; then exit 1; fi
sed -i '/^OLLAMA_TLS_VERIFY=/d' .env
if grep -q '/certs:ro' calls; then exit 1; fi
sed -i 's|^NLC_SUBSTRATE_CA_FILE=.*|NLC_SUBSTRATE_CA_FILE=/certs/ca.crt|' .env
# Both the business and internal endpoints ignore a missing CA when verification is disabled.
bash deploy.sh check
if grep -q '/certs:ro' calls; then exit 1; fi
sed -i 's/^NLC_SUBSTRATE_TLS_VERIFY=.*/NLC_SUBSTRATE_TLS_VERIFY=typo/' .env
if bash deploy.sh check; then exit 1; fi
sed -i '/^NLC_SUBSTRATE_TLS_VERIFY=/d' .env
bash deploy.sh check
if grep -q '/certs:ro' calls; then exit 1; fi
echo 'NLC_SUBSTRATE_TLS_VERIFY=true' >> .env
if EXPECTED_VERIFY=true bash deploy.sh check; then exit 1; fi
mkdir certs
echo fixture >certs/ca.crt
EXPECTED_VERIFY=true bash deploy.sh check
grep -q '/certs:ro' calls
sed -i 's/^NLC_SUBSTRATE_TLS_VERIFY=.*/NLC_SUBSTRATE_TLS_VERIFY=false/' .env
grep -q -- '-e GBRAIN_CATALOG_GENERAL_SOURCE' calls
if grep -Eq 'testsecret|docker0|--pull=always' calls; then exit 1; fi
touch data/pgdata/existing
touch bootstrap/cowork-ssh.enabled
chmod 0700 bootstrap
: > calls
bash deploy.sh start
check_bootstrap
[[ -f bootstrap/cowork-ssh.enabled ]]
chmod 0700 bootstrap
bash deploy.sh recreate
check_bootstrap
[[ -f bootstrap/cowork-ssh.enabled ]]
grep -q 'postgresql:ro' calls
if grep -q chown calls; then exit 1; fi
for flag in foreign offline; do
  touch "$flag"
  : > calls
  if bash deploy.sh recreate; then exit 1; fi
  if grep -Eq '^(stop |rm |run .* -d )' calls; then exit 1; fi
  rm "$flag"
done
echo corrupt >>images.tar
if bash deploy.sh install; then exit 1; fi
echo 'GBRAIN_COWORK_AUTHORITY_URL=https://legacy.example.org' >>.env
if bash deploy.sh check; then exit 1; fi
echo 'Verified offline deployment checks and failure guards'
