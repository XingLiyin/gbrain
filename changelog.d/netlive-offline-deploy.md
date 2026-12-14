**Netlive deployments can verify Substrate with a private CA and start offline without Docker Compose.**

### Fixed
- Forward the team source and CA path to the service account and validate Substrate certificates on both provisioning routes. Log status and failure categories without credentials.
- Add `gbrain netlive-check`, Docker preflight and startup scripts, DNS overrides, offline reranker settings, and separate acceptance checks for Netlive and gbrain.
