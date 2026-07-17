import { describe, expect, test, vi } from 'vitest';
import {
  createMultiConnectionPlatform,
  type Connection,
} from './mux-platform.js';
import type {
  Branch,
  Organization,
  Project,
  SupabasePlatform,
} from './types.js';

type FakeConnectionData = {
  organizations: { id: string; slug: string; name: string }[];
  projects: Project[];
  branches?: Branch[];
};

function project(overrides: Partial<Project> & Pick<Project, 'id'>): Project {
  return {
    ref: overrides.id,
    organization_id: 'org',
    organization_slug: 'org',
    name: `project-${overrides.id}`,
    status: 'ACTIVE_HEALTHY',
    created_at: '2024-01-01T00:00:00Z',
    region: 'us-east-1',
    ...overrides,
  };
}

/**
 * Builds an in-memory {@link SupabasePlatform} that only knows about the
 * resources it was seeded with. This mirrors how a real org-scoped token can
 * only see its own organization's resources.
 */
function createFakePlatform(data: FakeConnectionData): SupabasePlatform {
  const knownProjects = new Set([
    ...data.projects.map((p) => p.id),
    ...data.projects.map((p) => p.ref),
  ]);
  const branches = data.branches ?? [];

  return {
    account: {
      listOrganizations: vi.fn(async () => data.organizations),
      getOrganization: vi.fn(
        async (id: string): Promise<Organization> => ({
          id,
          name: id,
          allowed_release_channels: [],
          opt_in_tags: [],
        })
      ),
      listProjects: vi.fn(async () => data.projects),
      getProject: vi.fn(async (id: string) => {
        const found = data.projects.find((p) => p.id === id || p.ref === id);
        if (!found) throw new Error(`project ${id} not visible`);
        return found;
      }),
      createProject: vi.fn(async (options) =>
        project({
          id: 'new-project',
          organization_slug: options.organization_id,
        })
      ),
      pauseProject: vi.fn(async () => {}),
      restoreProject: vi.fn(async () => {}),
    },
    database: {
      executeSql: vi.fn(async (projectId: string) => {
        if (!knownProjects.has(projectId)) {
          throw new Error(`project ${projectId} not visible`);
        }
        return [{ connection: data.organizations[0]?.slug }] as any;
      }),
      listMigrations: vi.fn(async () => []),
      applyMigration: vi.fn(async () => {}),
    },
    branching: {
      listBranches: vi.fn(async (projectId: string) =>
        branches.filter((b) => b.project_ref === projectId)
      ),
      createBranch: vi.fn(async () => branches[0]!),
      deleteBranch: vi.fn(async () => {}),
      mergeBranch: vi.fn(async () => {}),
      resetBranch: vi.fn(async () => {}),
      rebaseBranch: vi.fn(async () => {}),
    },
  };
}

function setup(data: Record<string, FakeConnectionData>) {
  const connections: Connection[] = Object.entries(data).map(([id, d]) => ({
    id,
    platform: createFakePlatform(d),
  }));
  const platforms = Object.fromEntries(
    connections.map((c) => [c.id, c.platform])
  );
  return { platform: createMultiConnectionPlatform(connections), platforms };
}

describe('multi-connection platform', () => {
  test('aggregates organizations across all connections', async () => {
    const { platform } = setup({
      connection_1: {
        organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
        projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
      },
      connection_2: {
        organizations: [{ id: '2', slug: 'globex', name: 'Globex' }],
        projects: [project({ id: 'bbbbbbbbbbbbbbbbbbbb' })],
      },
    });

    const orgs = await platform.account!.listOrganizations();
    expect(orgs.map((o) => o.slug).sort()).toEqual(['acme', 'globex']);
  });

  test('aggregates projects across all connections', async () => {
    const { platform } = setup({
      connection_1: {
        organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
        projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
      },
      connection_2: {
        organizations: [{ id: '2', slug: 'globex', name: 'Globex' }],
        projects: [project({ id: 'bbbbbbbbbbbbbbbbbbbb' })],
      },
    });

    const projects = await platform.account!.listProjects();
    expect(projects.map((p) => p.id).sort()).toEqual([
      'aaaaaaaaaaaaaaaaaaaa',
      'bbbbbbbbbbbbbbbbbbbb',
    ]);
  });

  test('routes a project-scoped call to the owning connection', async () => {
    const { platform, platforms } = setup({
      connection_1: {
        organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
        projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
      },
      connection_2: {
        organizations: [{ id: '2', slug: 'globex', name: 'Globex' }],
        projects: [project({ id: 'bbbbbbbbbbbbbbbbbbbb' })],
      },
    });

    const result = await platform.database!.executeSql<{ connection: string }>(
      'bbbbbbbbbbbbbbbbbbbb',
      { query: 'select 1' }
    );

    expect(result).toEqual([{ connection: 'globex' }]);
    expect(platforms.connection_2!.database!.executeSql).toHaveBeenCalledOnce();
    expect(platforms.connection_1!.database!.executeSql).not.toHaveBeenCalled();
  });

  test('routes create_project to the connection owning the organization', async () => {
    const { platform, platforms } = setup({
      connection_1: {
        organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
        projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
      },
      connection_2: {
        organizations: [{ id: '2', slug: 'globex', name: 'Globex' }],
        projects: [project({ id: 'bbbbbbbbbbbbbbbbbbbb' })],
      },
    });

    await platform.account!.createProject({
      name: 'test',
      organization_id: 'globex',
      region: 'us-east-1',
    });

    expect(
      platforms.connection_2!.account!.createProject
    ).toHaveBeenCalledOnce();
    expect(
      platforms.connection_1!.account!.createProject
    ).not.toHaveBeenCalled();
  });

  test('throws an actionable error when no connection owns the project', async () => {
    const { platform } = setup({
      connection_1: {
        organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
        projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
      },
    });

    await expect(
      platform.database!.executeSql('unknown-project', { query: 'select 1' })
    ).rejects.toThrow(
      /not found in any of the authorized Supabase connections/
    );
  });

  test('routes branch-scoped calls to the owning connection', async () => {
    const branch: Branch = {
      id: 'branch-xyz',
      name: 'feature',
      project_ref: 'bbbbbbbbbbbbbbbbbbbb',
      parent_project_ref: 'bbbbbbbbbbbbbbbbbbbb',
      is_default: false,
      persistent: false,
      status: 'FUNCTIONS_DEPLOYED',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    };

    const { platform, platforms } = setup({
      connection_1: {
        organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
        projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
      },
      connection_2: {
        organizations: [{ id: '2', slug: 'globex', name: 'Globex' }],
        projects: [project({ id: 'bbbbbbbbbbbbbbbbbbbb' })],
        branches: [branch],
      },
    });

    // Warm the branch index the way a client would (list before mutating).
    await platform.branching!.listBranches('bbbbbbbbbbbbbbbbbbbb');
    await platform.branching!.deleteBranch('branch-xyz');

    expect(
      platforms.connection_2!.branching!.deleteBranch
    ).toHaveBeenCalledWith('branch-xyz');
    expect(
      platforms.connection_1!.branching!.deleteBranch
    ).not.toHaveBeenCalled();
  });

  test('discovers branch ownership when the index is cold', async () => {
    const branch: Branch = {
      id: 'branch-cold',
      name: 'feature',
      project_ref: 'bbbbbbbbbbbbbbbbbbbb',
      parent_project_ref: 'bbbbbbbbbbbbbbbbbbbb',
      is_default: false,
      persistent: false,
      status: 'FUNCTIONS_DEPLOYED',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    };

    const { platform, platforms } = setup({
      connection_1: {
        organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
        projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
      },
      connection_2: {
        organizations: [{ id: '2', slug: 'globex', name: 'Globex' }],
        projects: [project({ id: 'bbbbbbbbbbbbbbbbbbbb' })],
        branches: [branch],
      },
    });

    // No warm-up: mutate directly, forcing a discovery scan.
    await platform.branching!.mergeBranch('branch-cold');

    expect(platforms.connection_2!.branching!.mergeBranch).toHaveBeenCalledWith(
      'branch-cold'
    );
  });

  test('rejects duplicate connection ids', () => {
    const fake = createFakePlatform({ organizations: [], projects: [] });
    expect(() =>
      createMultiConnectionPlatform([
        { id: 'dup', platform: fake },
        { id: 'dup', platform: fake },
      ])
    ).toThrow(/Duplicate connection id/);
  });

  test('requires at least one connection', () => {
    expect(() => createMultiConnectionPlatform([])).toThrow(
      /At least one connection is required/
    );
  });

  test('surfaces partial listing failures without dropping healthy connections', async () => {
    const healthy = createFakePlatform({
      organizations: [{ id: '1', slug: 'acme', name: 'Acme' }],
      projects: [project({ id: 'aaaaaaaaaaaaaaaaaaaa' })],
    });
    const broken = createFakePlatform({ organizations: [], projects: [] });
    (
      broken.account!.listOrganizations as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error('token expired'));

    const platform = createMultiConnectionPlatform([
      { id: 'connection_1', platform: healthy },
      { id: 'connection_2', platform: broken },
    ]);

    const orgs = await platform.account!.listOrganizations();
    expect(orgs.map((o) => o.slug)).toEqual(['acme']);
  });
});
