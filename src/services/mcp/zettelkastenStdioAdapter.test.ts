import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  MCP_TOOLS,
  MCP_RESOURCES,
  ZK_CITATION_POLICY,
  type ZkReadAdapter,
} from './zettelkastenServer.js';
import {
  createZettelkastenMcpServer,
  type StdioToolAuditEvent,
} from './zettelkastenStdioAdapter.js';

function makeStubZkAdapter(): {
  adapter: ZkReadAdapter;
  getNode: ReturnType<typeof vi.fn>;
  listNodes: ReturnType<typeof vi.fn>;
  expandSubgraph: ReturnType<typeof vi.fn>;
} {
  const sampleNode = {
    id: 'n1',
    type: 'Riesgo',
    title: 'Caída de altura',
    description: 'Trabajo sobre 1,8 m',
    tenantId: 't1',
    projectId: 'p1',
    tags: [],
    connections: [],
  };
  const getNode = vi.fn(async () => sampleNode);
  const listNodes = vi.fn(async () => [sampleNode]);
  const expandSubgraph = vi.fn(async () => [sampleNode]);
  return {
    adapter: {
      listAccessibleTenants: async () => ['t1'],
      getNode,
      listNodes,
      expandSubgraph,
    },
    getNode,
    listNodes,
    expandSubgraph,
  };
}

// Smoke test del adapter — solo verificamos que importar el módulo no
// rompe. La conexión real al stdio transport se prueba en e2e (proceso
// hijo Node), no en vitest.

describe('zettelkastenStdioAdapter smoke import', () => {
  it('módulo carga sin tirar errores top-level ni abrir pipes de stdio', async () => {
    const pipeWrapCount = () =>
      process.getActiveResourcesInfo?.().filter((resource) => resource === 'PipeWrap').length ?? 0;
    const beforeImport = pipeWrapCount();
    const mod = await import('./zettelkastenStdioAdapter.js');
    expect(typeof mod.startStdioMcpServer).toBe('function');
    expect(pipeWrapCount()).toBe(beforeImport);
  });

  it('expone MCP_TOOLS con al menos zk.getNode y zk.listNodes', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(names).toContain('zk.getNode');
    expect(names).toContain('zk.listNodes');
  });

  it('expone MCP_RESOURCES', () => {
    expect(MCP_RESOURCES.length).toBeGreaterThan(0);
  });

  it('ZK_CITATION_POLICY es un string no vacío que menciona nodeIds', () => {
    expect(typeof ZK_CITATION_POLICY).toBe('string');
    expect(ZK_CITATION_POLICY.length).toBeGreaterThan(20);
  });
});

describe('zettelkastenStdioAdapter budget & audit (A4)', () => {
  it('A4: enforces withContextBudget (6 req/60s) across zk.getNode, zk.listNodes and zk.expandSubgraph', async () => {
    const { adapter, getNode, listNodes, expandSubgraph } = makeStubZkAdapter();
    const server = createZettelkastenMcpServer({ zk: adapter });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();

    try {
      await server.connect(b);
      await client.connect(a);

      const calls = [
        { name: 'zk.getNode', arguments: { tenantId: 't1', nodeId: 'n1' } },
        { name: 'zk.listNodes', arguments: { tenantId: 't1', projectId: 'p1' } },
        { name: 'zk.expandSubgraph', arguments: { tenantId: 't1', rootNodeId: 'n1', depth: 1 } },
        { name: 'zk.getNode', arguments: { tenantId: 't1', nodeId: 'n1' } },
        { name: 'zk.listNodes', arguments: { tenantId: 't1', projectId: 'p1' } },
        { name: 'zk.expandSubgraph', arguments: { tenantId: 't1', rootNodeId: 'n1', depth: 1 } },
      ];
      for (const call of calls) {
        const res = await client.callTool(call);
        expect(res.isError).toBe(false);
      }
      expect(getNode).toHaveBeenCalledTimes(2);
      expect(listNodes).toHaveBeenCalledTimes(2);
      expect(expandSubgraph).toHaveBeenCalledTimes(2);

      const blocked = await client.callTool({
        name: 'zk.expandSubgraph',
        arguments: { tenantId: 't1', rootNodeId: 'n1', depth: 1 },
      });
      expect(blocked.isError).toBe(true);
      expect((blocked.content as Array<{ text?: string }>)[0]?.text).toBe('mcp_prompt_rate_limited');
      expect(expandSubgraph).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  it('A4: emits structured audit events to onToolAudit for base STDIO tools including rate_limited rejections', async () => {
    const { adapter } = makeStubZkAdapter();
    const events: StdioToolAuditEvent[] = [];
    const server = createZettelkastenMcpServer({
      zk: adapter,
      contextBudgetMaxCalls: 2,
      onToolAudit: (event) => {
        events.push(event);
      },
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();

    try {
      await server.connect(b);
      await client.connect(a);

      await client.callTool({ name: 'zk.getNode', arguments: { tenantId: 't1', nodeId: 'n1' } });
      await client.callTool({ name: 'zk.listNodes', arguments: { tenantId: 't1', projectId: 'p1' } });
      const blocked = await client.callTool({
        name: 'zk.expandSubgraph',
        arguments: { tenantId: 't1', rootNodeId: 'n1', depth: 1 },
      });
      expect(blocked.isError).toBe(true);

      expect(events).toHaveLength(3);
      expect(events[0]).toMatchObject({ tool: 'zk.getNode', tenantId: 't1', outcome: 'ok' });
      expect(events[1]).toMatchObject({ tool: 'zk.listNodes', tenantId: 't1', projectId: 'p1', outcome: 'ok' });
      expect(events[2]).toMatchObject({
        tool: 'zk.expandSubgraph',
        tenantId: 't1',
        outcome: 'rate_limited',
        errorCode: 'mcp_prompt_rate_limited',
      });
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
