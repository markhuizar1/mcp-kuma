import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/server.js';
import { TOOL_NAMES } from '../src/tools/definitions.js';
import { MemorySource } from './tool-source.js';

async function connectedClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(new MemorySource());
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('createMcpServer', () => {
  it('an in-memory MCP client lists exactly the five read-only tools', async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
      expect(tools).toHaveLength(5);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
      }
    } finally {
      await close();
    }
  });

  it('a tool call reaches the shared source and returns its answer', async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: 'kuma_salud_conexion', arguments: {} });
      expect(result.isError).toBeFalsy();
      const content = result.content as { type: string; text?: string }[];
      expect(content[0]?.type).toBe('text');
      expect(content[0]?.text?.length ?? 0).toBeGreaterThan(0);
    } finally {
      await close();
    }
  });

  it('a call with invalid arguments is an error result, not a crash', async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: 'kuma_listar_monitores', arguments: { estado: 'rojo' } });
      expect(result.isError).toBe(true);
    } finally {
      await close();
    }
  });
});
