import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { TOOL_DEFINITIONS } from './tools/definitions.js';
import { runTool } from './tools/handlers.js';
import type { KumaSource } from './tools/source.js';

export const SERVER_NAME = 'mcp-kuma';
export const SERVER_VERSION = '0.1.0';

/**
 * A new MCP server with the five read-only tools, all reading from the same Kuma source. HTTP mode creates
 * one per session; the Kuma connection and its cache are shared.
 */
export function createMcpServer(source: KumaSource): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  for (const definition of TOOL_DEFINITIONS) {
    server.registerTool(
      definition.name,
      {
        title: definition.title,
        description: definition.description,
        inputSchema: definition.inputSchema,
        annotations: definition.annotations,
      },
      async (args) => runTool(definition.name, args, source),
    );
  }
  return server;
}

/** STDIO mode: the MCP server talks over stdin/stdout. Logs go to stderr, so stdout stays protocol-only. */
export async function startStdioServer(source: KumaSource): Promise<McpServer> {
  const server = createMcpServer(source);
  await server.connect(new StdioServerTransport());
  return server;
}
