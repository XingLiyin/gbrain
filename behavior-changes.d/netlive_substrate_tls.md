---
kind: default
---
New Netlive offline deployments using the supplied environment template skip Substrate certificate and hostname verification. Use this setting only on a trusted network. An impersonated server can receive access tokens and return false grants. Set NLC_SUBSTRATE_TLS_VERIFY=true to verify the server and supply NLC_SUBSTRATE_CA_FILE for a private CA. Existing deployments that omit the setting continue to verify the server.
