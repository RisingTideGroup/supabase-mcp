#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseArgs } from 'node:util';
import packageJson from '../../package.json' with { type: 'json' };
import { createSupabaseApiPlatform } from '../platform/api-platform.js';
import { createSupabaseMultiConnectionPlatform } from '../platform/mux-platform.js';
import type { SupabasePlatform } from '../platform/types.js';
import { createSupabaseMcpServer } from '../server.js';
import { parseList } from './util.js';

const { version } = packageJson;

async function main() {
  const {
    values: {
      ['access-token']: cliAccessToken,
      ['project-ref']: projectId,
      ['read-only']: readOnly,
      ['api-url']: apiUrl,
      ['version']: showVersion,
      ['features']: cliFeatures,
    },
  } = parseArgs({
    options: {
      ['access-token']: {
        type: 'string',
        multiple: true,
      },
      ['project-ref']: {
        type: 'string',
      },
      ['read-only']: {
        type: 'boolean',
        default: false,
      },
      ['api-url']: {
        type: 'string',
      },
      ['version']: {
        type: 'boolean',
      },
      ['features']: {
        type: 'string',
      },
    },
  });

  if (showVersion) {
    console.log(version);
    process.exit(0);
  }

  // `--access-token` may be provided multiple times to authorize several
  // Supabase connections (e.g. one OAuth token per organization) at once.
  const cliAccessTokens = cliAccessToken ?? [];
  const envAccessToken = process.env.SUPABASE_ACCESS_TOKEN;
  const accessTokens =
    cliAccessTokens.length > 0
      ? cliAccessTokens
      : envAccessToken
        ? [envAccessToken]
        : [];

  if (accessTokens.length === 0) {
    console.error(
      'Please provide an access token with the --access-token flag (repeatable to authorize multiple organizations) or set the SUPABASE_ACCESS_TOKEN environment variable'
    );
    process.exit(1);
  }

  const features = cliFeatures ? parseList(cliFeatures) : undefined;

  const platform: SupabasePlatform =
    accessTokens.length === 1
      ? createSupabaseApiPlatform({
          accessToken: accessTokens[0]!,
          apiUrl,
        })
      : createSupabaseMultiConnectionPlatform(
          accessTokens.map((accessToken) => ({ accessToken, apiUrl }))
        );

  const server = createSupabaseMcpServer({
    platform,
    projectId,
    readOnly,
    features,
  });

  const transport = new StdioServerTransport();

  await server.connect(transport);
}

main().catch(console.error);
