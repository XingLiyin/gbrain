**The Netlive offline template now lets gbrain connect to Substrate over HTTPS without installing a private CA.**

### Changed
- `NLC_SUBSTRATE_TLS_VERIFY` defaults to `false` for trusted networks. The setting applies to Substrate authorization, admin enrollment, service token exchange, identity introspection, and the deployment check. Set it to `true` to enable certificate and hostname verification.
- `OLLAMA_TLS_VERIFY` defaults to `false` for the configured Ollama endpoint, including embedding, chat and model probes. Set it to `true` to enable verification for that provider.

<!-- behavior-change: netlive_substrate_tls -->
