/**
 * Coordinates per-workspace Postgres provisioning, partial-completion recovery,
 * and idempotent retries across automatic creation (`POST /api/workspaces`) and
 * explicit provisioning (`POST /api/workspaces/:id/database`).
 */

import { encryptSecret } from '../lib/mfa';
import {
  dbGetWorkspaceDatabase,
  dbGetWorkspaceDatabaseCredential,
  dbInsertWorkspaceDatabase,
  dbListCatalogedDatabaseNames,
  dbListUnprovisionedWorkspaceSlugs,
  dbRecordActivity,
  dbSetWorkspaceDatabaseCredential,
  type DbWorkspaceDatabaseRow,
} from './db';
import {
  dropProvisionedDatabase,
  ensureProvisionedDatabasePermissions,
  findUncatalogedWorkspaceDatabases,
  inspectClusterDatabase,
  normalizeSlugBase,
  provisionDatabase,
  provisioningConfigured,
  recoverProvisionedDatabase,
  type ProvisionedDatabase,
} from './provisioning';
import { randomUUID } from 'crypto';

export type EnsureWorkspaceDatabaseResult =
  | { status: 'unconfigured' }
  | {
      status: 'created' | 'recovered';
      database: DbWorkspaceDatabaseRow;
      connectionString: string;
      credentialStored: boolean;
    }
  | {
      status: 'already_provisioned';
      database: DbWorkspaceDatabaseRow;
      connectionString: null;
      credentialStored: boolean;
    };

async function persistEncryptedCredential(workspaceId: string, password: string): Promise<boolean> {
  if (!process.env['OCTO_MFA_SECRET']) {
    console.warn(
      `[provisioning] OCTO_MFA_SECRET is unset; encrypted credential not stored for workspace ${workspaceId}`
    );
    return false;
  }
  await dbSetWorkspaceDatabaseCredential(workspaceId, encryptSecret(password));
  return true;
}

/**
 * Ensures `workspace` has a healthy, cataloged, and credentialed Postgres
 * database, recovering from partial completions or converging idempotently on
 * retries without blindly creating duplicate cluster databases or leaking roles.
 */
export async function ensureWorkspaceDatabase(
  workspace: { id: string; slug: string; name: string },
  principalId: string
): Promise<EnsureWorkspaceDatabaseResult> {
  if (!provisioningConfigured()) {
    return { status: 'unconfigured' };
  }

  const existing = await dbGetWorkspaceDatabase(workspace.id);
  if (existing) {
    const cluster = await inspectClusterDatabase(existing.dbName, existing.roleName);
    if (!cluster.dbExists) {
      throw new Error(
        `PROVISIONING_INCONSISTENT: catalog records database '${existing.dbName}' for workspace '${workspace.id}', but it does not exist in PostgreSQL`
      );
    }

    const storedCredential = await dbGetWorkspaceDatabaseCredential(workspace.id);
    if (!storedCredential || !cluster.roleExists || cluster.ownerName !== existing.roleName) {
      const recovered = await recoverProvisionedDatabase(existing.dbName, existing.roleName);
      const credentialStored = await persistEncryptedCredential(workspace.id, recovered.password);
      await dbRecordActivity(
        workspace.id,
        'workspace.database_provisioned',
        `Database '${existing.dbName}' recovered for workspace '${workspace.name}'`,
        null,
        principalId,
        { recovered: true }
      );
      return {
        status: 'recovered',
        database: existing,
        connectionString: recovered.connectionString,
        credentialStored,
      };
    }

    // Already cataloged, cluster DB + owning role exist, and encrypted credential
    // is stored: repair idempotent permissions/extensions WITHOUT rotating the
    // role password so existing client connection strings remain valid.
    await ensureProvisionedDatabasePermissions(existing.dbName, existing.roleName);
    return {
      status: 'already_provisioned',
      database: existing,
      connectionString: null,
      credentialStored: true,
    };
  }

  // No catalog row yet: check whether an earlier interrupted attempt already
  // created a matching uncataloged database on the cluster before minting a new one.
  const [catalogedNames, otherUnprovisionedSlugs] = await Promise.all([
    dbListCatalogedDatabaseNames(),
    dbListUnprovisionedWorkspaceSlugs(workspace.id),
  ]);
  const uncataloged = await findUncatalogedWorkspaceDatabases(workspace.slug, catalogedNames);
  if (uncataloged.length > 1) {
    throw new Error(
      `PROVISIONING_RECOVERY_AMBIGUOUS: multiple uncataloged databases match workspace '${workspace.slug}' (${uncataloged.map((c) => c.dbName).join(', ')})`
    );
  }

  let provisioned: ProvisionedDatabase;
  let isRecovered = false;
  if (uncataloged.length === 1) {
    const targetBase = normalizeSlugBase(workspace.slug);
    const collidingSlug = otherUnprovisionedSlugs.find((slug) => normalizeSlugBase(slug) === targetBase);
    if (collidingSlug) {
      throw new Error(
        `PROVISIONING_RECOVERY_AMBIGUOUS: uncataloged database '${uncataloged[0]!.dbName}' could belong to '${workspace.slug}' or '${collidingSlug}'`
      );
    }
    provisioned = await recoverProvisionedDatabase(uncataloged[0]!.dbName, uncataloged[0]!.roleName);
    isRecovered = true;
  } else {
    provisioned = await provisionDatabase(workspace.slug);
  }

  let database: DbWorkspaceDatabaseRow;
  try {
    database = await dbInsertWorkspaceDatabase(
      randomUUID(),
      workspace.id,
      provisioned.dbName,
      provisioned.roleName,
      principalId
    );
  } catch (err) {
    // Clean up newly created cluster resources if catalog insertion fails (for
    // example on a concurrent 23505 unique-constraint race), never dropping a
    // pre-existing database we were attempting to recover.
    if (!isRecovered) {
      await dropProvisionedDatabase(provisioned.dbName, provisioned.roleName).catch((cleanupErr) => {
        console.error(
          `[provisioning] failed to drop uncataloged database ${provisioned.dbName} after catalog error:`,
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
        );
      });
    }
    if ((err as { code?: string } | null)?.code === '23505') {
      const winner = await dbGetWorkspaceDatabase(workspace.id);
      if (winner) {
        const hasCred = Boolean(await dbGetWorkspaceDatabaseCredential(workspace.id));
        return {
          status: 'already_provisioned',
          database: winner,
          connectionString: null,
          credentialStored: hasCred,
        };
      }
    }
    throw err;
  }

  const credentialStored = await persistEncryptedCredential(workspace.id, provisioned.password);
  await dbRecordActivity(
    workspace.id,
    'workspace.database_provisioned',
    `Database '${database.dbName}' ${isRecovered ? 'recovered' : 'provisioned'} for workspace '${workspace.name}'`,
    null,
    principalId,
    isRecovered ? { recovered: true } : {}
  );

  return {
    status: isRecovered ? 'recovered' : 'created',
    database,
    connectionString: provisioned.connectionString,
    credentialStored,
  };
}

/**
 * Provisions a newly created workspace's own Postgres database after
 * `dbCreateWorkspaceAtomic` commits. Returns `true` when the workspace has a
 * provisioned database (newly created, recovered, or already present), `false`
 * when `OCTO_ADMIN_URL` is unconfigured, and throws on real provisioning errors
 * so the caller can report and record them accurately.
 */
export async function autoProvisionWorkspaceDatabase(
  workspace: { id: string; slug: string; name: string },
  principalId: string
): Promise<boolean> {
  const outcome = await ensureWorkspaceDatabase(workspace, principalId);
  if (outcome.status === 'unconfigured') {
    console.warn(
      `[provisioning] workspace '${workspace.slug}' created without a database: OCTO_ADMIN_URL is not set`
    );
    return false;
  }
  return true;
}
