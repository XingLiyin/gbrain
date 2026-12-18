---
kind: default
---
Netlive deployments default to skipping certificate and hostname verification for all Substrate HTTPS requests, including service authentication and identity introspection. Use this setting only on a trusted network. An impersonated server can receive access tokens and return false grants. Set NLC_SUBSTRATE_TLS_VERIFY=true to verify the server and supply NLC_SUBSTRATE_CA_FILE for a private CA.

Ollama HTTPS requests also skip certificate and hostname verification by default. Set OLLAMA_TLS_VERIFY=true to enable verification for Ollama model calls and probes.
