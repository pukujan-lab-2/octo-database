/**
 * Unit and regression tests: provisioned-database naming, connection-string
 * construction, template0 fallback, role cleanup on failed CREATE DATABASE,
 * recovery from partially completed provisioning, and idempotent retries.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminQueryClient } from '../../src/server/provisioning';

const SUFFIX = 'ab12cd34';

async function freshModule(): Promise<typeof import('../../src/server/provisioning')> {
  vi.resetModules();
  return import('../../src/server/provisioning');
}

describe('deriveDatabaseNames', () => {
  it('derives a distinct database and role from the slug and suffix', async () => {
    const { deriveDatabaseNames } = await freshModule();
    const { dbName, roleName } = deriveDatabaseNames('my-project', SUFFIX);
    expect(dbName).toBe(`octo_ws_my_project_${SUFFIX}`);
    expect(roleName).toBe(`octo_ws_my_project_${SUFFIX}_rw`);
    expect(dbName).not.toBe(roleName);
  });

  it('is deterministic for the same slug and suffix', async () => {
    const { deriveDatabaseNames } = await freshModule();
    expect(deriveDatabaseNames('alpha', SUFFIX)).toEqual(deriveDatabaseNames('alpha', SUFFIX));
  });

  it('produces different names for different suffixes', async () => {
    const { deriveDatabaseNames } = await freshModule();
    expect(deriveDatabaseNames('alpha', 'aaaaaaaa').dbName).not.toBe(
      deriveDatabaseNames('alpha', 'bbbbbbbb').dbName
    );
  });

  it('reduces an adversarial slug to a safe identifier', async () => {
    const { deriveDatabaseNames } = await freshModule();
    const { dbName, roleName } = deriveDatabaseNames('Weird"Slug\'; DROP--', SUFFIX);
    for (const name of [dbName, roleName]) {
      expect(name).toMatch(/^[a-z0-9_]+$/);
      expect(name).not.toContain('"');
      expect(name).not.toContain("'");
    }
  });

  it('stays inside the 63-byte identifier limit for a very long slug', async () => {
    const { deriveDatabaseNames } = await freshModule();
    const { dbName, roleName } = deriveDatabaseNames('x'.repeat(300), SUFFIX);
    expect(dbName.length).toBeLessThanOrEqual(63);
    expect(roleName.length).toBeLessThanOrEqual(63);
  });

  it('falls back to a base name when the slug has no usable characters', async () => {
    const { deriveDatabaseNames } = await freshModule();
    const { dbName } = deriveDatabaseNames('!!!', SUFFIX);
    expect(dbName).toBe(`octo_ws_ws_${SUFFIX}`);
  });
});

describe('provisioning configuration', () => {
  const original = process.env['OCTO_ADMIN_URL'];
  const originalHost = process.env['OCTO_DB_PUBLIC_HOST'];
  const originalPort = process.env['OCTO_DB_PUBLIC_PORT'];

  afterEach(() => {
    if (original === undefined) delete process.env['OCTO_ADMIN_URL'];
    else process.env['OCTO_ADMIN_URL'] = original;
    if (originalHost === undefined) delete process.env['OCTO_DB_PUBLIC_HOST'];
    else process.env['OCTO_DB_PUBLIC_HOST'] = originalHost;
    if (originalPort === undefined) delete process.env['OCTO_DB_PUBLIC_PORT'];
    else process.env['OCTO_DB_PUBLIC_PORT'] = originalPort;
  });

  it('reports unconfigured when OCTO_ADMIN_URL is unset', async () => {
    delete process.env['OCTO_ADMIN_URL'];
    const { provisioningConfigured } = await freshModule();
    expect(provisioningConfigured()).toBe(false);
  });

  it('reports configured when OCTO_ADMIN_URL is set', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { provisioningConfigured } = await freshModule();
    expect(provisioningConfigured()).toBe(true);
  });

  it('addresses the provisioned database and role, not the control database', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { buildConnectionString } = await freshModule();
    const url = new URL(buildConnectionString('octo_ws_a_ab12cd34_rw', 's3cret', 'octo_ws_a_ab12cd34'));
    expect(url.username).toBe('octo_ws_a_ab12cd34_rw');
    expect(url.pathname).toBe('/octo_ws_a_ab12cd34');
    expect(url.hostname).toBe('octo-db');
    expect(url.port).toBe('5432');
  });

  it('honours a public host and port override for clients', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    process.env['OCTO_DB_PUBLIC_HOST'] = 'db.example.com';
    process.env['OCTO_DB_PUBLIC_PORT'] = '54329';
    const { buildConnectionString } = await freshModule();
    const url = new URL(buildConnectionString('octo_ws_a_ab12cd34_rw', 's3cret', 'octo_ws_a_ab12cd34'));
    expect(url.hostname).toBe('db.example.com');
    expect(url.port).toBe('54329');
  });
});

describe('dropProvisionedDatabase', () => {
  const original = process.env['OCTO_ADMIN_URL'];

  afterEach(() => {
    if (original === undefined) delete process.env['OCTO_ADMIN_URL'];
    else process.env['OCTO_ADMIN_URL'] = original;
  });

  it('refuses an identifier that is not the shape this module generates', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { dropProvisionedDatabase } = await freshModule();
    await expect(
      dropProvisionedDatabase('octo_ws_x"; DROP DATABASE postgres; --', 'octo_ws_x_rw')
    ).rejects.toThrow(/Unsafe generated database identifier/);
  });

  it('fails closed when no privileged credential is configured', async () => {
    delete process.env['OCTO_ADMIN_URL'];
    const { dropProvisionedDatabase } = await freshModule();
    await expect(
      dropProvisionedDatabase('octo_ws_a_ab12cd34', 'octo_ws_a_ab12cd34_rw')
    ).rejects.toThrow(/PROVISIONING_NOT_CONFIGURED/);
  });
});

describe('provisionDatabase resilience and cleanup regressions', () => {
  const original = process.env['OCTO_ADMIN_URL'];

  afterEach(() => {
    if (original === undefined) delete process.env['OCTO_ADMIN_URL'];
    else process.env['OCTO_ADMIN_URL'] = original;
  });

  it('falls back to TEMPLATE template0 when template1 has a collation version mismatch', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { provisionDatabase } = await freshModule();
    const executed: string[] = [];

    const client: AdminQueryClient = {
      async query(text: string) {
        executed.push(text);
        if (text.includes('AS taken')) {
          return { rows: [{ taken: false }] as any };
        }
        if (text.startsWith('CREATE DATABASE') && !text.includes('TEMPLATE template0')) {
          const err = new Error(
            'template database "template1" has a collation version mismatch (2.36 vs 2.41)'
          ) as Error & { code?: string };
          err.code = 'XX000';
          throw err;
        }
        return { rows: [] as any };
      },
    };

    const enabledFor: string[] = [];
    const provisioned = await provisionDatabase('geopolicy-checker', {
      client,
      enableExtensions: async (db) => {
        enabledFor.push(db);
      },
    });

    expect(provisioned.dbName).toMatch(/^octo_ws_geopolicy_checker_[0-9a-f]{8}$/);
    expect(provisioned.roleName).toBe(`${provisioned.dbName}_rw`);
    expect(executed.some((s) => s.startsWith('CREATE ROLE'))).toBe(true);
    expect(executed.some((s) => s.startsWith('CREATE DATABASE') && s.includes('TEMPLATE template0'))).toBe(true);
    expect(executed.some((s) => s.startsWith('DROP ROLE'))).toBe(false);
    expect(enabledFor).toEqual([provisioned.dbName]);
  });

  it('falls back to TEMPLATE template0 when template1 is busy (55006)', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { provisionDatabase } = await freshModule();
    const executed: string[] = [];

    const client: AdminQueryClient = {
      async query(text: string) {
        executed.push(text);
        if (text.includes('AS taken')) return { rows: [{ taken: false }] as any };
        if (text.startsWith('CREATE DATABASE') && !text.includes('TEMPLATE template0')) {
          const err = new Error('source database "template1" is being accessed by other users') as Error & {
            code?: string;
          };
          err.code = '55006';
          throw err;
        }
        return { rows: [] as any };
      },
    };

    const provisioned = await provisionDatabase('busy-template', {
      client,
      enableExtensions: async () => {},
    });
    expect(provisioned.dbName).toMatch(/^octo_ws_busy_template_[0-9a-f]{8}$/);
    expect(executed.filter((s) => s.startsWith('CREATE DATABASE'))).toHaveLength(2);
  });

  it('drops the newly created role when CREATE DATABASE fails fatally', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { provisionDatabase } = await freshModule();
    const executed: string[] = [];
    let createdRole: string | null = null;

    const client: AdminQueryClient = {
      async query(text: string) {
        executed.push(text);
        if (text.includes('AS taken')) return { rows: [{ taken: false }] as any };
        const roleMatch = /^CREATE ROLE "([^"]+)"/.exec(text);
        if (roleMatch) {
          createdRole = roleMatch[1]!;
          return { rows: [] as any };
        }
        if (text.startsWith('CREATE DATABASE')) {
          const err = new Error('disk full while creating database') as Error & { code?: string };
          err.code = '53100';
          throw err;
        }
        return { rows: [] as any };
      },
    };

    await expect(
      provisionDatabase('geopolicy-checker', { client, enableExtensions: async () => {} })
    ).rejects.toThrow(/disk full/);

    expect(createdRole).not.toBeNull();
    expect(executed).toContain(`DROP ROLE IF EXISTS "${createdRole}"`);
    expect(executed.some((s) => s.startsWith('DROP DATABASE'))).toBe(false);
  });

  it('drops both database and role if post-create GRANT/REVOKE fails', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { provisionDatabase } = await freshModule();
    const executed: string[] = [];

    const client: AdminQueryClient = {
      async query(text: string) {
        executed.push(text);
        if (text.includes('AS taken')) return { rows: [{ taken: false }] as any };
        if (text.startsWith('GRANT CONNECT')) {
          throw new Error('unexpected grant failure');
        }
        return { rows: [] as any };
      },
    };

    await expect(
      provisionDatabase('grant-fail', { client, enableExtensions: async () => {} })
    ).rejects.toThrow(/unexpected grant failure/);

    expect(executed.some((s) => s.startsWith('DROP DATABASE IF EXISTS') && s.includes('WITH (FORCE)'))).toBe(true);
    expect(executed.some((s) => s.startsWith('DROP ROLE IF EXISTS'))).toBe(true);
  });

  it('recovers an uncataloged partially provisioned database and repairs ownership/grants', async () => {
    process.env['OCTO_ADMIN_URL'] = 'postgresql://postgres:pw@octo-db:5432/postgres';
    const { findUncatalogedWorkspaceDatabases, recoverProvisionedDatabase } = await freshModule();
    const executed: string[] = [];

    const client: AdminQueryClient = {
      async query(text: string) {
        executed.push(text);
        if (text.includes('FROM pg_database d') && text.includes('JOIN pg_roles r')) {
          return {
            rows: [
              { dbName: 'octo_ws_geopolicy_checker_11111111', roleName: 'octo_ws_geopolicy_checker_11111111_rw' },
              { dbName: 'octo_ws_geopolicy_checker_57f747af', roleName: 'octo_ws_geopolicy_checker_57f747af_rw' },
            ] as any,
          };
        }
        if (text.includes('AS "dbExists"')) {
          return {
            rows: [
              {
                dbExists: true,
                roleExists: true,
                ownerName: 'postgres',
              },
            ] as any,
          };
        }
        return { rows: [] as any };
      },
    };

    const candidates = await findUncatalogedWorkspaceDatabases(
      'geopolicy-checker',
      ['octo_ws_geopolicy_checker_11111111'],
      client
    );
    expect(candidates).toEqual([
      {
        dbName: 'octo_ws_geopolicy_checker_57f747af',
        roleName: 'octo_ws_geopolicy_checker_57f747af_rw',
      },
    ]);

    const recovered = await recoverProvisionedDatabase(
      candidates[0]!.dbName,
      candidates[0]!.roleName,
      { client, enableExtensions: async () => {} }
    );
    expect(recovered.dbName).toBe('octo_ws_geopolicy_checker_57f747af');
    expect(recovered.roleName).toBe('octo_ws_geopolicy_checker_57f747af_rw');
    expect(executed.some((s) => s.startsWith('ALTER ROLE "octo_ws_geopolicy_checker_57f747af_rw"'))).toBe(true);
    expect(
      executed.some(
        (s) =>
          s ===
          'ALTER DATABASE "octo_ws_geopolicy_checker_57f747af" OWNER TO "octo_ws_geopolicy_checker_57f747af_rw"'
      )
    ).toBe(true);
    expect(
      executed.some((s) => s === 'REVOKE CONNECT ON DATABASE "octo_ws_geopolicy_checker_57f747af" FROM PUBLIC')
    ).toBe(true);
  });
});
