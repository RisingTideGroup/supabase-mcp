import packageJson from '../package.json' with { type: 'json' };

export type { ToolCallCallback } from '@supabase/mcp-utils';
export type { SupabasePlatform } from './platform/index.js';
export {
  createMultiConnectionPlatform,
  createSupabaseMultiConnectionPlatform,
  type Connection,
  type SupabaseConnectionOptions,
} from './platform/mux-platform.js';
export {
  createSupabaseMcpServer,
  type SupabaseMcpServerOptions,
} from './server.js';
export {
  CURRENT_FEATURE_GROUPS,
  type FeatureGroup,
} from './types.js';
export const version = packageJson.version;

export {
  createToolSchemas,
  supabaseMcpToolSchemas,
} from './tools/tool-schemas.js';
