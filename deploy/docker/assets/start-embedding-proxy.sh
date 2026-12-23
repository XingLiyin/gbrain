#!/usr/bin/env bash
# Run the standalone HAProxy process using the existing Ollama endpoint.
set -euo pipefail
umask 077

die() { echo "[embedding-proxy] $*" >&2; exit 1; }
positive_int() {
    local name=$1 max=$2 value=${!1}
    [[ "$value" =~ ^[1-9][0-9]{0,8}$ ]] && (( value <= max )) || die "$name must be an integer from 1 to $max"
}

export EMBEDDING_PROXY_BIND=${EMBEDDING_PROXY_BIND:-127.0.0.1}
export EMBEDDING_PROXY_PORT=${EMBEDDING_PROXY_PORT:-3100}
export EMBEDDING_PROXY_MAX_CONCURRENCY=${EMBEDDING_PROXY_MAX_CONCURRENCY:-2}
export EMBEDDING_PROXY_MAX_CLIENTS=${EMBEDDING_PROXY_MAX_CLIENTS:-128}
export EMBEDDING_PROXY_QUEUE_TIMEOUT_MS=${EMBEDDING_PROXY_QUEUE_TIMEOUT_MS:-30000}
export EMBEDDING_PROXY_API_KEY=${EMBEDDING_PROXY_API_KEY:-}
export OLLAMA_API_KEY=${OLLAMA_API_KEY:-}

[[ "$EMBEDDING_PROXY_BIND" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'EMBEDDING_PROXY_BIND must be an IPv4 address'
positive_int EMBEDDING_PROXY_PORT 65535
positive_int EMBEDDING_PROXY_MAX_CONCURRENCY 1024
positive_int EMBEDDING_PROXY_MAX_CLIENTS 4096
positive_int EMBEDDING_PROXY_QUEUE_TIMEOUT_MS 300000
(( EMBEDDING_PROXY_MAX_CLIENTS >= EMBEDDING_PROXY_MAX_CONCURRENCY )) || die 'MAX_CLIENTS must be at least MAX_CONCURRENCY'

# Parse the trusted deployment URL without interpolating it into shell code or
# HAProxy directives. Keep a custom reverse-proxy prefix if one was supplied.
[[ "${OLLAMA_BASE_URL:-}" =~ ^(https?)://([a-zA-Z0-9._-]+)(:([0-9]{1,5}))?(/[a-zA-Z0-9._~/%-]*)?$ ]] || die 'OLLAMA_BASE_URL must be an HTTP(S) endpoint without credentials or a query string'
scheme=${BASH_REMATCH[1]}
host=${BASH_REMATCH[2]}
port=${BASH_REMATCH[4]}
base_path=${BASH_REMATCH[5]}
if [[ -z "$port" ]]; then
    if [[ "$scheme" == https ]]; then port=443; else port=80; fi
fi
[[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die 'Invalid Ollama port'
base_path=${base_path%/}
export EMBEDDING_PROXY_UPSTREAM_PATH="${base_path:-/v1}/embeddings"
export EMBEDDING_PROXY_UPSTREAM_AUTHORITY="$host:$port"

tls_verify=${OLLAMA_TLS_VERIFY:-false}
[[ "$tls_verify" == true || "$tls_verify" == false ]] || die 'OLLAMA_TLS_VERIFY must be true or false'
tls_options=()
if [[ "$scheme" == https ]]; then
    tls_options=(ssl sni "str($host)" check-sni "$host")
    if [[ "$tls_verify" == true ]]; then
        tls_options+=(verify required ca-file /etc/ssl/certs/ca-certificates.crt verifyhost "$host")
    else
        tls_options+=(verify none)
    fi
fi

template=${EMBEDDING_PROXY_CONFIG_TEMPLATE:-/usr/local/share/gbrain/embedding-proxy.cfg}
config=${EMBEDDING_PROXY_CONFIG_PATH:-/run/embedding-proxy/haproxy.cfg}
cat "$template" >"$config"
printf '    server ollama %s maxconn %s check' "$EMBEDDING_PROXY_UPSTREAM_AUTHORITY" "$EMBEDDING_PROXY_MAX_CONCURRENCY" >>"$config"
if (( ${#tls_options[@]} )); then printf ' %s' "${tls_options[@]}" >>"$config"; fi
printf '\n' >>"$config"

# Debian's package lives in /usr/sbin, which a non-root login shell may
# omit from PATH. Keep the PATH fallback for the official HAProxy image.
if [[ -x /usr/sbin/haproxy ]]; then
    haproxy_bin=/usr/sbin/haproxy
else
    haproxy_bin=$(command -v haproxy) || die 'HAProxy executable not found'
fi
"$haproxy_bin" -c -f "$config"
[[ "${1:-}" != --check ]] || exit 0
exec "$haproxy_bin" -db -f "$config"
