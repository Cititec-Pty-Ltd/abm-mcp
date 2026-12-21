import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError } from './config.js';
import { getRegistry } from './registry.js';
import { createServer } from './server.js';
import { logger } from './utils/logger.js';

// A malformed configuration stops the server at once with a message naming the key
// (never a value). No organisation is contacted at startup.
try {
  const reg = getRegistry();
  logger.info('ABM organisations configured', { count: reg.orgs.length, names: reg.orgs.map((o) => o.name) });
} catch (err) {
  if (err instanceof ConfigError) {
    logger.error(`Configuration error: ${err.message}`);
    process.exit(78);
  }
  throw err;
}

const server = createServer();
const transport = new StdioServerTransport();
await server.connect(transport);
logger.info('ABM MCP server started (stdio)');
