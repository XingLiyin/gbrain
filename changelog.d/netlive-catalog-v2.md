**Netlive can now search a shared general catalog and a separate catalog for each Cowork.**

### Added
- Configure `GBRAIN_CATALOG_GENERAL_SOURCE` and `GBRAIN_CATALOG_COWORK_SOURCES` to index administrator-maintained repositories and return scoped v2 routes. Authenticated users can browse public general pages without joining a Cowork.
- Operators can update existing device grants with `gbrain provision catalog-reconcile <slug>` or withdraw catalog access with `--revoke` without rotating secrets.
- With SSH enrollment enabled, Substrate system administrators can use Netlive's `cowork_admin.py grant --general` to register a dedicated writer key for `general`. The bootstrap administrator has no direct grant on this repository. Operators must revoke static Git keys separately when roles change.
- Both SSH enrollment paths now verify roles via Substrate's `GET /api/admin/session/me`. Upgrade Substrate first. New Cowork grants require the target to appear in both `coworkAdminOf` and `activeCoworkAdminOf`.
