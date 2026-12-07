/**
 * Process role parsing for stateless multi-instance deployments (Slice M10A).
 *
 * `OCTO_ROLE` splits the monolith cleanly without splitting the codebase:
 * - `all` (default): serves HTTP/MCP routes AND runs background workers/schedulers.
 * - `api`: serves HTTP/MCP routes ONLY (safe to scale horizontally across replicas).
 * - `worker`: runs background workers/schedulers ONLY (plus lightweight `/health`).
 */

export type OctoRole = 'api' | 'worker' | 'all';

const VALID_ROLES: ReadonlySet<string> = new Set<OctoRole>(['api', 'worker', 'all']);

/**
 * Parses `OCTO_ROLE` (case-insensitive, trimmed). Unset or blank values default
 * to `'all'`. Any invalid value throws immediately so misconfigured deployments
 * fail fast at startup.
 */
export function parseOctoRole(raw: string | undefined): OctoRole {
  if (raw === undefined) return 'all';
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return 'all';
  if (VALID_ROLES.has(normalized)) return normalized as OctoRole;
  throw new Error(
    `Invalid OCTO_ROLE "${raw}": expected one of "api", "worker", or "all".`
  );
}

/** True when this process serves the full HTTP/MCP/OAuth API surface. */
export function shouldServeApi(role: OctoRole): boolean {
  return role === 'api' || role === 'all';
}

/** True when this process runs background queue drains, retention sweeps, and analytics schedules. */
export function shouldRunSchedulers(role: OctoRole): boolean {
  return role === 'worker' || role === 'all';
}
