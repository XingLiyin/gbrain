**The Netlive offline template now lets gbrain connect to Substrate over HTTPS without installing a private CA.**

### Changed
- The template sets `NLC_SUBSTRATE_TLS_VERIFY=false` for trusted networks. This disables certificate and hostname verification for Substrate authorization requests and the corresponding deployment check. Existing deployments that omit the setting still verify certificates.

<!-- behavior-change: netlive_substrate_tls -->
