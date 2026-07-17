import type { InitData } from '@supabase/mcp-utils';
import {
  createSupabaseApiPlatform,
  type SupabaseApiPlatformOptions,
} from './api-platform.js';
import type {
  AccountOperations,
  BranchingOperations,
  DatabaseOperations,
  DebuggingOperations,
  DevelopmentOperations,
  EdgeFunctionsOperations,
  ExecuteSqlOptions,
  Project,
  StorageOperations,
  SupabasePlatform,
} from './types.js';

/**
 * Options for a single connection within a multi-connection platform.
 *
 * A connection is one authorized Supabase credential (typically an
 * org-scoped OAuth access token). Each connection is given a stable `id`
 * so it can be referenced in diagnostics.
 */
export type SupabaseConnectionOptions = SupabaseApiPlatformOptions & {
  /**
   * Stable identifier for this connection. Defaults to `connection_<n>`
   * based on the connection's position in the list.
   */
  id?: string;
};

/**
 * A single authorized connection: a stable id paired with the platform
 * implementation backing it.
 */
export type Connection = {
  id: string;
  platform: SupabasePlatform;
};

function requireOps<T extends keyof SupabasePlatform>(
  connection: Connection,
  group: T
): NonNullable<SupabasePlatform[T]> {
  const ops = connection.platform[group];
  if (!ops) {
    throw new Error(
      `Connection '${connection.id}' does not support '${group}' operations.`
    );
  }
  return ops as NonNullable<SupabasePlatform[T]>;
}

/**
 * Combines multiple authorized Supabase connections into a single
 * {@link SupabasePlatform}.
 *
 * Each Supabase OAuth access token is scoped to a single organization, so a
 * lone token can only ever reach one org. This platform holds several tokens
 * at once and routes every request to the connection that owns the targeted
 * resource:
 *
 * - Account listings (`list_organizations`, `list_projects`) are aggregated
 *   across all connections.
 * - Project-, organization-, and branch-scoped operations are dispatched to
 *   the owning connection. Project refs, organization ids/slugs, and branch
 *   ids are globally unique within Supabase, so the correct connection can be
 *   resolved from the identifier already present in the request — no extra
 *   `connection_id` argument is required on the tools.
 *
 * Ownership is discovered lazily and cached. A cache miss triggers a refresh
 * before the request is rejected, so newly created resources resolve without
 * a restart.
 */
export function createMultiConnectionPlatform(
  connections: Connection[]
): SupabasePlatform {
  if (connections.length === 0) {
    throw new Error(
      'At least one connection is required to create a multi-connection platform.'
    );
  }

  const ids = new Set<string>();
  for (const { id } of connections) {
    if (ids.has(id)) {
      throw new Error(`Duplicate connection id '${id}'.`);
    }
    ids.add(id);
  }

  const connectionList = connections.map((c) => c.id).join(', ');

  // Ownership indexes. Keys are the identifiers that tools route by; values
  // are the owning connection.
  const projectIndex = new Map<string, Connection>();
  const orgIndex = new Map<string, Connection>();
  const branchIndex = new Map<string, Connection>();

  // Per-connection project lists, kept in sync with `projectIndex`. Used to
  // scope branch discovery to the projects a connection actually owns.
  const projectsByConnection = new Map<string, Project[]>();

  function indexProjects(connection: Connection, projects: Project[]) {
    projectsByConnection.set(connection.id, projects);
    for (const project of projects) {
      projectIndex.set(project.id, connection);
      projectIndex.set(project.ref, connection);
    }
  }

  /**
   * Runs a task against every connection, returning only the results that
   * succeeded. Connections that throw (e.g. an expired token) are collected
   * so callers can decide whether a total failure is fatal.
   */
  async function forEachConnection<T>(
    task: (connection: Connection) => Promise<T>
  ): Promise<{
    results: { connection: Connection; value: T }[];
    errors: unknown[];
  }> {
    const settled = await Promise.allSettled(
      connections.map(async (connection) => ({
        connection,
        value: await task(connection),
      }))
    );

    const results: { connection: Connection; value: T }[] = [];
    const errors: unknown[] = [];
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        results.push(outcome.value);
      } else {
        errors.push(outcome.reason);
      }
    }
    return { results, errors };
  }

  async function refreshProjectIndex() {
    const { results } = await forEachConnection((connection) =>
      requireOps(connection, 'account').listProjects()
    );

    projectIndex.clear();
    projectsByConnection.clear();
    for (const { connection, value } of results) {
      indexProjects(connection, value);
    }
  }

  async function getConnectionForProject(
    projectId: string
  ): Promise<Connection> {
    if (!projectIndex.has(projectId)) {
      await refreshProjectIndex();
    }

    const connection = projectIndex.get(projectId);
    if (!connection) {
      throw new Error(
        `Project '${projectId}' was not found in any of the authorized Supabase connections (${connectionList}). The connection for the owning organization may be missing, or its access token may be invalid or expired.`
      );
    }
    return connection;
  }

  async function refreshOrgIndex() {
    const { results } = await forEachConnection((connection) =>
      requireOps(connection, 'account').listOrganizations()
    );

    orgIndex.clear();
    for (const { connection, value } of results) {
      for (const org of value) {
        orgIndex.set(org.id, connection);
        orgIndex.set(org.slug, connection);
      }
    }
  }

  async function getConnectionForOrg(
    organizationId: string
  ): Promise<Connection> {
    if (!orgIndex.has(organizationId)) {
      await refreshOrgIndex();
    }

    const connection = orgIndex.get(organizationId);
    if (!connection) {
      throw new Error(
        `Organization '${organizationId}' was not found in any of the authorized Supabase connections (${connectionList}). The connection for this organization may be missing, or its access token may be invalid or expired.`
      );
    }
    return connection;
  }

  async function getConnectionForBranch(branchId: string): Promise<Connection> {
    const cached = branchIndex.get(branchId);
    if (cached) {
      return cached;
    }

    // Branch ids aren't returned by any account-level listing, so discover
    // ownership by scanning each connection's projects for the branch. This
    // is a rare, cache-warmed path (list_branches populates the index first).
    await refreshProjectIndex();

    for (const connection of connections) {
      const projects = projectsByConnection.get(connection.id) ?? [];
      for (const project of projects) {
        try {
          const branches = await requireOps(
            connection,
            'branching'
          ).listBranches(project.ref);
          for (const branch of branches) {
            branchIndex.set(branch.id, connection);
          }
          if (branchIndex.has(branchId)) {
            return connection;
          }
        } catch {
          // Skip projects that can't be inspected (e.g. branching disabled).
        }
      }
    }

    throw new Error(
      `Branch '${branchId}' was not found in any of the authorized Supabase connections (${connectionList}).`
    );
  }

  const account: AccountOperations = {
    async listOrganizations() {
      const { results, errors } = await forEachConnection((connection) =>
        requireOps(connection, 'account').listOrganizations()
      );

      orgIndex.clear();
      const organizations: { id: string; slug: string; name: string }[] = [];
      for (const { connection, value } of results) {
        for (const org of value) {
          orgIndex.set(org.id, connection);
          orgIndex.set(org.slug, connection);
        }
        organizations.push(...value);
      }

      if (organizations.length === 0 && errors.length > 0) {
        throw new AggregateError(
          errors,
          `Failed to list organizations for all ${connections.length} connections (${connectionList}).`
        );
      }

      return organizations;
    },
    async getOrganization(organizationId: string) {
      const connection = await getConnectionForOrg(organizationId);
      return requireOps(connection, 'account').getOrganization(organizationId);
    },
    async listProjects() {
      const { results, errors } = await forEachConnection((connection) =>
        requireOps(connection, 'account').listProjects()
      );

      projectIndex.clear();
      projectsByConnection.clear();
      const projects: Project[] = [];
      for (const { connection, value } of results) {
        indexProjects(connection, value);
        projects.push(...value);
      }

      if (projects.length === 0 && errors.length > 0) {
        throw new AggregateError(
          errors,
          `Failed to list projects for all ${connections.length} connections (${connectionList}).`
        );
      }

      return projects;
    },
    async getProject(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'account').getProject(projectId);
    },
    async createProject(options) {
      const connection = await getConnectionForOrg(options.organization_id);
      const project = await requireOps(connection, 'account').createProject(
        options
      );
      // Route follow-up calls (e.g. status polling) without a refresh.
      projectIndex.set(project.id, connection);
      projectIndex.set(project.ref, connection);
      return project;
    },
    async pauseProject(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'account').pauseProject(projectId);
    },
    async restoreProject(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'account').restoreProject(projectId);
    },
  };

  const database: DatabaseOperations = {
    async executeSql<T>(projectId: string, options: ExecuteSqlOptions) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'database').executeSql<T>(
        projectId,
        options
      );
    },
    async listMigrations(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'database').listMigrations(projectId);
    },
    async applyMigration(projectId: string, options) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'database').applyMigration(
        projectId,
        options
      );
    },
  };

  const functions: EdgeFunctionsOperations = {
    async listEdgeFunctions(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'functions').listEdgeFunctions(projectId);
    },
    async getEdgeFunction(projectId: string, functionSlug: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'functions').getEdgeFunction(
        projectId,
        functionSlug
      );
    },
    async deployEdgeFunction(projectId: string, options) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'functions').deployEdgeFunction(
        projectId,
        options
      );
    },
  };

  const debugging: DebuggingOperations = {
    async getLogs(projectId: string, options) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'debugging').getLogs(projectId, options);
    },
    async getSecurityAdvisors(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'debugging').getSecurityAdvisors(projectId);
    },
    async getPerformanceAdvisors(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'debugging').getPerformanceAdvisors(
        projectId
      );
    },
  };

  const development: DevelopmentOperations = {
    async getProjectUrl(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'development').getProjectUrl(projectId);
    },
    async getPublishableKeys(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'development').getPublishableKeys(
        projectId
      );
    },
    async generateTypescriptTypes(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'development').generateTypescriptTypes(
        projectId
      );
    },
  };

  const storage: StorageOperations = {
    async getStorageConfig(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'storage').getStorageConfig(projectId);
    },
    async updateStorageConfig(projectId: string, config) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'storage').updateStorageConfig(
        projectId,
        config
      );
    },
    async listAllBuckets(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      return requireOps(connection, 'storage').listAllBuckets(projectId);
    },
  };

  const branching: BranchingOperations = {
    async listBranches(projectId: string) {
      const connection = await getConnectionForProject(projectId);
      const branches = await requireOps(connection, 'branching').listBranches(
        projectId
      );
      for (const branch of branches) {
        branchIndex.set(branch.id, connection);
      }
      return branches;
    },
    async createBranch(projectId: string, options) {
      const connection = await getConnectionForProject(projectId);
      const branch = await requireOps(connection, 'branching').createBranch(
        projectId,
        options
      );
      branchIndex.set(branch.id, connection);
      return branch;
    },
    async deleteBranch(branchId: string) {
      const connection = await getConnectionForBranch(branchId);
      branchIndex.delete(branchId);
      return requireOps(connection, 'branching').deleteBranch(branchId);
    },
    async mergeBranch(branchId: string) {
      const connection = await getConnectionForBranch(branchId);
      return requireOps(connection, 'branching').mergeBranch(branchId);
    },
    async resetBranch(branchId: string, options) {
      const connection = await getConnectionForBranch(branchId);
      return requireOps(connection, 'branching').resetBranch(branchId, options);
    },
    async rebaseBranch(branchId: string) {
      const connection = await getConnectionForBranch(branchId);
      return requireOps(connection, 'branching').rebaseBranch(branchId);
    },
  };

  return {
    async init(info: InitData) {
      await Promise.all(
        connections.map((connection) => connection.platform.init?.(info))
      );
    },
    account,
    database,
    functions,
    debugging,
    development,
    storage,
    branching,
  };
}

/**
 * Convenience factory that builds a multi-connection platform directly from a
 * list of credentials, assigning each a stable `connection_<n>` id when one
 * isn't provided.
 */
export function createSupabaseMultiConnectionPlatform(
  connectionOptions: SupabaseConnectionOptions[]
): SupabasePlatform {
  const connections: Connection[] = connectionOptions.map((options, index) => ({
    id: options.id ?? `connection_${index + 1}`,
    platform: createSupabaseApiPlatform(options),
  }));

  return createMultiConnectionPlatform(connections);
}
