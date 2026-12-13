/**
 * Unit and regression tests for `ensureWorkspaceDatabase` and
 * `autoProvisionWorkspaceDatabase` (`src/server/auto-provision.ts`):
 * - recovery from partially completed provisioning (uncataloged DB, or cataloged DB missing credential)
 * - idempotent retries preserving existing databases and credentials
 * - refusal on ambiguous uncataloged candidates instead of blindly creating duplicates
 * - cleanup of race-losing databases on concurrent 23505 catalog conflict
 * - accurate failure reporting when a cataloged database is missing on the cluster
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dbMocks = {
  dbGetWorkspaceDatabase: vi.fn(),
  dbGetWorkspaceDatabaseCredential: vi.fn(),
  dbInsertWorkspaceDatabase: vi.fn(),
  dbListCatalogedDatabaseNames: vi.fn(),
  dbListUnprovisionedWorkspaceSlugs: vi.fn(),
  dbRecordActivity: vi.fn(),
  dbSetWorkspaceDatabaseCredential: vi.fn(),
};

const provisioningMocks = {
  dropProvisionedDatabase: vi.fn(),
  ensureProvisionedDatabasePermissions: vi.fn(),
  findUncatalogedWorkspaceDatabases: vi.fn(),
  inspectClusterDatabase: vi.fn(),
  normalizeSlugBase: vi.fn((slug: string) =>
    slug
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'ws'
  ),
  provisionDatabase: vi.fn(),
  provisioningConfigured: vi.fn(),
  recoverProvisionedDatabase: vi.fn(),
};

vi.mock('../../src/server/db', () => dbMocks);
vi.mock('../../src/server/provisioning', () => provisioningMocks);

const WORKSPACE = {
  id: 'ec50ef92-48a7-4d0e-92c2-3f382e4613fd',
  slug: 'geopolicy-checker',
  name: 'geopolicy checker',
};
const PRINCIPAL_ID = '0db36ada-53a3-454a-a18b-697220bb9cbc';

describe('ensureWorkspaceDatabase & autoProvisionWorkspaceDatabase', () => {
  const originalMfaSecret = process.env['OCTO_MFA_SECRET'];

  beforeEach(() => {
    vi.clearAllMocks();
    process.env['OCTO_MFA_SECRET'] = 'test-mfa-secret-key';
    provisioningMocks.provisioningConfigured.mockReturnValue(true);
    dbMocks.dbListCatalogedDatabaseNames.mockResolvedValue([]);
    dbMocks.dbListUnprovisionedWorkspaceSlugs.mockResolvedValue([]);
    dbMocks.dbRecordActivity.mockResolvedValue(undefined);
    dbMocks.dbSetWorkspaceDatabaseCredential.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalMfaSecret === undefined) delete process.env['OCTO_MFA_SECRET'];
    else process.env['OCTO_MFA_SECRET'] = originalMfaSecret;
  });

  it('recovers an uncataloged partially provisioned database without creating a second one', async () => {
    const { ensureWorkspaceDatabase } = await import('../../src/server/auto-provision');

    dbMocks.dbGetWorkspaceDatabase.mockResolvedValue(null);
    provisioningMocks.findUncatalogedWorkspaceDatabases.mockResolvedValue([
      {
        dbName: 'octo_ws_geopolicy_checker_57f747af',
        roleName: 'octo_ws_geopolicy_checker_57f747af_rw',
      },
    ]);
    provisioningMocks.recoverProvisionedDatabase.mockResolvedValue({
      dbName: 'octo_ws_geopolicy_checker_57f747af',
      roleName: 'octo_ws_geopolicy_checker_57f747af_rw',
      password: 'fresh-password',
      connectionString:
        'postgresql://octo_ws_geopolicy_checker_57f747af_rw:fresh-password@octo-db:5432/octo_ws_geopolicy_checker_57f747af',
    });
    const catalogRow = {
      id: '4ea62a88-93d7-4797-bef3-cbfa335b8bd6',
      workspaceId: WORKSPACE.id,
      dbName: 'octo_ws_geopolicy_checker_57f747af',
      roleName: 'octo_ws_geopolicy_checker_57f747af_rw',
      status: 'active',
      createdAt: '2026-12-12T17:13:46Z',
    };
    dbMocks.dbInsertWorkspaceDatabase.mockResolvedValue(catalogRow);

    const outcome = await ensureWorkspaceDatabase(WORKSPACE, PRINCIPAL_ID);

    expect(outcome.status).toBe('recovered');
    if (outcome.status !== 'recovered') throw new Error('expected recovered');
    expect(outcome.database).toEqual(catalogRow);
    expect(outcome.credentialStored).toBe(true);
    expect(provisioningMocks.provisionDatabase).not.toHaveBeenCalled();
    expect(provisioningMocks.recoverProvisionedDatabase).toHaveBeenCalledWith(
      'octo_ws_geopolicy_checker_57f747af',
      'octo_ws_geopolicy_checker_57f747af_rw'
    );
    expect(dbMocks.dbSetWorkspaceDatabaseCredential).toHaveBeenCalledTimes(1);
  });

  it('is idempotent on retry when already provisioned and preserves existing credentials', async () => {
    const { ensureWorkspaceDatabase } = await import('../../src/server/auto-provision');

    const catalogRow = {
      id: '4ea62a88-93d7-4797-bef3-cbfa335b8bd6',
      workspaceId: WORKSPACE.id,
      dbName: 'octo_ws_geopolicy_checker_57f747af',
      roleName: 'octo_ws_geopolicy_checker_57f747af_rw',
      status: 'active',
      createdAt: '2026-12-12T17:13:46Z',
    };
    dbMocks.dbGetWorkspaceDatabase.mockResolvedValue(catalogRow);
    provisioningMocks.inspectClusterDatabase.mockResolvedValue({
      dbExists: true,
      roleExists: true,
      ownerName: 'octo_ws_geopolicy_checker_57f747af_rw',
    });
    dbMocks.dbGetWorkspaceDatabaseCredential.mockResolvedValue('iv.tag.cipher');
    provisioningMocks.ensureProvisionedDatabasePermissions.mockResolvedValue(undefined);

    const outcome = await ensureWorkspaceDatabase(WORKSPACE, PRINCIPAL_ID);

    expect(outcome).toEqual({
      status: 'already_provisioned',
      database: catalogRow,
      connectionString: null,
      credentialStored: true,
    });
    expect(provisioningMocks.provisionDatabase).not.toHaveBeenCalled();
    expect(provisioningMocks.recoverProvisionedDatabase).not.toHaveBeenCalled();
    expect(dbMocks.dbSetWorkspaceDatabaseCredential).not.toHaveBeenCalled();
  });

  it('recovers missing encrypted credential when catalog row already exists', async () => {
    const { ensureWorkspaceDatabase } = await import('../../src/server/auto-provision');

    const catalogRow = {
      id: '4ea62a88-93d7-4797-bef3-cbfa335b8bd6',
      workspaceId: WORKSPACE.id,
      dbName: 'octo_ws_geopolicy_checker_57f747af',
      roleName: 'octo_ws_geopolicy_checker_57f747af_rw',
      status: 'active',
      createdAt: '2026-12-12T17:13:46Z',
    };
    dbMocks.dbGetWorkspaceDatabase.mockResolvedValue(catalogRow);
    provisioningMocks.inspectClusterDatabase.mockResolvedValue({
      dbExists: true,
      roleExists: true,
      ownerName: 'octo_ws_geopolicy_checker_57f747af_rw',
    });
    dbMocks.dbGetWorkspaceDatabaseCredential.mockResolvedValue(null);
    provisioningMocks.recoverProvisionedDatabase.mockResolvedValue({
      dbName: catalogRow.dbName,
      roleName: catalogRow.roleName,
      password: 'rotated-password',
      connectionString: 'postgresql://role:rotated-password@octo-db:5432/db',
    });

    const outcome = await ensureWorkspaceDatabase(WORKSPACE, PRINCIPAL_ID);

    expect(outcome.status).toBe('recovered');
    expect(dbMocks.dbSetWorkspaceDatabaseCredential).toHaveBeenCalledTimes(1);
    expect(provisioningMocks.provisionDatabase).not.toHaveBeenCalled();
  });

  it('reports PROVISIONING_INCONSISTENT if catalog row points to a missing cluster database', async () => {
    const { ensureWorkspaceDatabase } = await import('../../src/server/auto-provision');

    dbMocks.dbGetWorkspaceDatabase.mockResolvedValue({
      id: '4ea62a88-93d7-4797-bef3-cbfa335b8bd6',
      workspaceId: WORKSPACE.id,
      dbName: 'octo_ws_geopolicy_checker_missing1',
      roleName: 'octo_ws_geopolicy_checker_missing1_rw',
      status: 'active',
      createdAt: '2026-12-12T17:13:46Z',
    });
    provisioningMocks.inspectClusterDatabase.mockResolvedValue({
      dbExists: false,
      roleExists: false,
      ownerName: null,
    });

    await expect(ensureWorkspaceDatabase(WORKSPACE, PRINCIPAL_ID)).rejects.toThrow(
      /PROVISIONING_INCONSISTENT/
    );
  });

  it('fails closed on ambiguous uncataloged candidates instead of creating another database', async () => {
    const { ensureWorkspaceDatabase } = await import('../../src/server/auto-provision');

    dbMocks.dbGetWorkspaceDatabase.mockResolvedValue(null);
    provisioningMocks.findUncatalogedWorkspaceDatabases.mockResolvedValue([
      { dbName: 'octo_ws_geopolicy_checker_11111111', roleName: 'octo_ws_geopolicy_checker_11111111_rw' },
      { dbName: 'octo_ws_geopolicy_checker_22222222', roleName: 'octo_ws_geopolicy_checker_22222222_rw' },
    ]);

    await expect(ensureWorkspaceDatabase(WORKSPACE, PRINCIPAL_ID)).rejects.toThrow(
      /PROVISIONING_RECOVERY_AMBIGUOUS/
    );
    expect(provisioningMocks.provisionDatabase).not.toHaveBeenCalled();
  });

  it('drops the newly created database and role when losing a concurrent 23505 catalog race', async () => {
    const { ensureWorkspaceDatabase } = await import('../../src/server/auto-provision');

    const winningRow = {
      id: 'winner-id',
      workspaceId: WORKSPACE.id,
      dbName: 'octo_ws_geopolicy_checker_aaaaaaaa',
      roleName: 'octo_ws_geopolicy_checker_aaaaaaaa_rw',
      status: 'active',
      createdAt: '2026-12-12T17:13:46Z',
    };
    dbMocks.dbGetWorkspaceDatabase
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(winningRow);
    provisioningMocks.findUncatalogedWorkspaceDatabases.mockResolvedValue([]);
    provisioningMocks.provisionDatabase.mockResolvedValue({
      dbName: 'octo_ws_geopolicy_checker_bbbbbbbb',
      roleName: 'octo_ws_geopolicy_checker_bbbbbbbb_rw',
      password: 'loser-password',
      connectionString: 'postgresql://loser@octo-db:5432/loser',
    });
    const conflict = new Error('duplicate key value violates unique constraint') as Error & { code?: string };
    conflict.code = '23505';
    dbMocks.dbInsertWorkspaceDatabase.mockRejectedValue(conflict);
    provisioningMocks.dropProvisionedDatabase.mockResolvedValue(undefined);
    dbMocks.dbGetWorkspaceDatabaseCredential.mockResolvedValue('iv.tag.winner');

    const outcome = await ensureWorkspaceDatabase(WORKSPACE, PRINCIPAL_ID);

    expect(provisioningMocks.dropProvisionedDatabase).toHaveBeenCalledWith(
      'octo_ws_geopolicy_checker_bbbbbbbb',
      'octo_ws_geopolicy_checker_bbbbbbbb_rw'
    );
    expect(outcome).toEqual({
      status: 'already_provisioned',
      database: winningRow,
      connectionString: null,
      credentialStored: true,
    });
  });
});
