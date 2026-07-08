-- Template names are unique PER-ORG, not globally.
--
-- Clients (comp/kortix) name templates by a content hash (kortix-default-<hash>,
-- kortix-tpl-<hash>) that is identical across orgs for identical content. The old
-- app-level uniqueness check was GLOBAL, so when a second org built the same-named
-- image the first org already had, /from-build returned 409 and the build failed
-- (a real prod incident: kortix-dev could not build kortix-default-ccb374fbbeb3
-- because it already existed). On-disk rootfs is org-prefixed (`<orgId>__<name>`),
-- so two orgs owning the same name never clash on disk.
--
-- This index is the defense-in-depth backstop for the app-level check
-- (pickBuildHost, now org-scoped + idempotent). It is a PARTIAL index over LIVE
-- templates only: deprecated/failed rows (incl. the `__deleted_<ulid>` reaped
-- names) are excluded, so a rebuild after a failure never trips it. org_id NULL
-- (admin/cluster-wide templates like pt-base) is covered by a second partial
-- index keyed on name alone — those remain globally unique.
--
-- SAFE: this RELAXES the old global uniqueness (which was app-only, never a DB
-- constraint) to per-org. No existing row can violate it — same-org live-name
-- duplicates could not exist under the old global check.

CREATE UNIQUE INDEX IF NOT EXISTS templates_org_name_live_idx
  ON templates (org_id, name)
  WHERE org_id IS NOT NULL AND state NOT IN ('deprecated', 'failed');

CREATE UNIQUE INDEX IF NOT EXISTS templates_global_name_live_idx
  ON templates (name)
  WHERE org_id IS NULL AND state NOT IN ('deprecated', 'failed');
