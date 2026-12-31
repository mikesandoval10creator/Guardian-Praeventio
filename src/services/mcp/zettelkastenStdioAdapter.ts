// Praeventio Guard — Sprint 45 D.11 (cierre): stdio adapter para MCP server.
//
// Wrapper que conecta el motor puro `zettelkastenServer.ts` con
// `@modelcontextprotocol/sdk` (transport stdio). Permite que Claude
// Desktop / Gemini CLI / ChatGPT MCP consuman el Zettelkasten del
// tenant vía configuración `mcp.json`.
//
// Read-only por política. Citation policy se inyecta en system-prompt
// vía la metadata del server.
//
// Build flag: este adapter SE EJECUTA en un proceso Node separado
// (entrypoint `bin/mcp-server.mjs`) — no se bundlea con la app web.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  EmptyResultSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  MCP_TOOLS,
  MCP_RESOURCES,
  ZK_CITATION_POLICY,
  handleMcpRequest,
  type ZkReadAdapter,
} from './zettelkastenServer.js';

import { analyzeProjectWithClient, PROJECT_ANALYSIS_TOOL, type SamplingProject } from './projectAnalysis.js';
import { ACTION_PROMPTS, LEGAL_SEARCH_TOOL, prepareActionPrompt, searchNormativeForMcp } from './actionPrompts.js';
import type { NormativeRetriever } from '../rag/nativeNormativeContext.js';
import { TYPED_EDGES_TOOL, typedEdgesInput, type TypedEdgesReader } from './typedEdges.js';

export interface StdioToolAuditEvent {
  tool: string;
  tenantId?: string;
  projectId?: string;
  outcome: 'ok' | 'error' | 'rate_limited';
  errorCode?: string;
  timestamp: string;
}

export interface StdioAdapterConfig {
  serverName?: string;
  serverVersion?: string;
  /** Adapter inyectado por el caller (lee de Firestore en runtime). */
  zk: ZkReadAdapter;
  /** Operator opt-in for sharing these projects with the client's own model. */
  samplingProjects?: readonly SamplingProject[];
  /** Bounded public-law retrieval, with no inference or embedding dependency. */
  retrieveNormative?: NormativeRetriever;
  /** Explicit operator opt-in, read-only typed relations. Hidden when absent. */
  readEdges?: TypedEdgesReader;
  /** Best-effort structured audit sink invoked for every tools/call invocation. */
  onToolAudit?: (event: StdioToolAuditEvent) => void | Promise<void>;
  /** Session-local ceiling for context/read tool calls per 60s window. Default 6. */
  contextBudgetMaxCalls?: number;
}

/**
 * Crea y conecta un MCP server stdio. El proceso se mantiene vivo
 * hasta SIGINT. Returns el handle del server por si caller quiere
 * llamar `server.close()` explícito.
 */
export function createZettelkastenMcpServer(config: StdioAdapterConfig): Server {
  const server = new Server(
    {
      name: config.serverName ?? 'praeventio-zettelkasten',
      version: config.serverVersion ?? '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      // Citation policy va en el server-side instructions para que el
      // cliente LLM siempre cite nodos en sus respuestas.
      instructions: ZK_CITATION_POLICY,
    },
  );

  const samplingEnabled = () => Boolean(config.samplingProjects?.length && server.getClientCapabilities()?.sampling);
  const edgeReader = config.readEdges;
  const edgeProjects = config.samplingProjects?.map(p => ({ ...p })) ?? [];
  const edgesEnabled = () => Boolean(edgeReader && edgeProjects.length);
  // Session-local abuse ceiling: no background generation or unbounded fan-out.
  let samplingBusy = false;
  let windowStartedAt = Date.now();
  let windowCalls = 0;

  // Prepared prompts do not require client sampling. Context sharing still
  // requires the same explicit operator project opt-in. Public retrieval and
  // the 3 base ZK tools share this session-local read ceiling.
  const maxContextCalls =
    typeof config.contextBudgetMaxCalls === 'number' &&
    Number.isFinite(config.contextBudgetMaxCalls) &&
    config.contextBudgetMaxCalls > 0
      ? Math.trunc(config.contextBudgetMaxCalls)
      : 6;
  let contextBusy = false;
  let contextWindow = Date.now();
  let contextCalls = 0;
  async function withContextBudget<T>(fn: () => Promise<T>): Promise<T> {
    if (Date.now() - contextWindow >= 60_000) { contextWindow = Date.now(); contextCalls = 0; }
    if (contextBusy || contextCalls >= maxContextCalls) throw new Error('mcp_prompt_rate_limited');
    contextBusy = true; contextCalls++;
    try { return await fn(); } finally { contextBusy = false; }
  }
  const emitAudit = async (event: StdioToolAuditEvent): Promise<void> => {
    if (!config.onToolAudit) return;
    try {
      await config.onToolAudit(event);
    } catch {
      // Audit sink must never break or leak details into the MCP response.
    }
  };
  const extractScopeArgs = (args: Record<string, unknown> | undefined): { tenantId?: string; projectId?: string } => ({
    ...(typeof args?.tenantId === 'string' ? { tenantId: args.tenantId } : {}),
    ...(typeof args?.projectId === 'string' ? { projectId: args.projectId } : {}),
  });
  const promptDeps = () => ({ zk: config.zk, allowedProjects: config.samplingProjects ?? [],
    retrieveNormative: config.retrieveNormative });
  const safeContextError = (error: unknown) => error instanceof Error
    && /^mcp_(?:prompt|sampling)_[a-z_]+$/.test(error.message) ? error.message : 'mcp_prompt_unavailable';

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: config.samplingProjects?.length ? ACTION_PROMPTS : [],
  }));
  server.setRequestHandler(GetPromptRequestSchema, async request => {
    if (!config.samplingProjects?.length) throw new Error('mcp_prompt_not_enabled');
    try { return await withContextBudget(() => prepareActionPrompt(request.params.name, request.params.arguments ?? {}, promptDeps())); }
    catch (error) { throw new Error(safeContextError(error), { cause: error }); }
  });

  // ── tools/list ─────────────────────────────────────────────────────────
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...MCP_TOOLS, ...(config.retrieveNormative ? [LEGAL_SEARCH_TOOL] : []),
      ...(edgesEnabled() ? [TYPED_EDGES_TOOL] : []),
      ...(samplingEnabled() ? [PROJECT_ANALYSIS_TOOL] : [])],
  }));

  // Codex P2 fix (PR #263, 2026-05-15): poblar allowedTenantIds desde el
  // adapter en lugar de pasar Set vacío. Sin esto, `ctx.allowedTenantIds.has()`
  // rechaza TODAS las requests con "tenantId not accessible" — haciendo el
  // stdio server inútil. El adapter ya expone listAccessibleTenants() y el
  // caller (server.ts / bin/mcp-server.mjs) lo configura con su política.
  // Cacheamos por proceso para no re-leer Firestore por cada request; el
  // stdio MCP server normalmente sirve a un único cliente LLM por proceso.
  let cachedAllowedTenants: Set<string> | null = null;
  const getAllowedTenants = async (): Promise<Set<string>> => {
    if (cachedAllowedTenants) return cachedAllowedTenants;
    const tenants = await config.zk.listAccessibleTenants();
    cachedAllowedTenants = new Set(tenants);
    return cachedAllowedTenants;
  };

  // ── tools/call ─────────────────────────────────────────────────────────
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
    const scope = extractScopeArgs(rawArgs);
    const ts = () => new Date().toISOString();

    if (toolName === TYPED_EDGES_TOOL.name) {
      try {
        if (!edgeReader || !edgeProjects.length) throw new Error('mcp_edges_not_enabled');
        const result = await withContextBudget(async () => {
          const input = typedEdgesInput.safeParse(rawArgs);
          if (!input.success) throw new Error('mcp_edges_invalid_arguments');
          const { tenantId, projectId } = input.data;
          if (!(await getAllowedTenants()).has(tenantId)
            || !edgeProjects.some(p => p.tenantId === tenantId && p.projectId === projectId)) {
            throw new Error('mcp_edges_scope_not_allowed');
          }
          return edgeReader(input.data);
        });
        await emitAudit({ tool: toolName, ...scope, outcome: 'ok', timestamp: ts() });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: false };
      } catch (error) {
        const message = error instanceof Error && /^mcp_(?:edges|prompt)_[a-z_]+$/.test(error.message)
          ? error.message : 'mcp_edges_unavailable';
        await emitAudit({
          tool: toolName,
          ...scope,
          outcome: message === 'mcp_prompt_rate_limited' ? 'rate_limited' : 'error',
          errorCode: message,
          timestamp: ts(),
        });
        return { content: [{ type: 'text' as const, text: message }], isError: true };
      }
    }
    if (toolName === LEGAL_SEARCH_TOOL.name) {
      try {
        const result = await withContextBudget(() => searchNormativeForMcp(rawArgs, promptDeps()));
        const isError = result.reason === 'store_unavailable';
        await emitAudit({
          tool: toolName,
          ...scope,
          outcome: isError ? 'error' : 'ok',
          ...(isError ? { errorCode: 'store_unavailable' } : {}),
          timestamp: ts(),
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError };
      } catch (error) {
        const code = safeContextError(error);
        await emitAudit({
          tool: toolName,
          ...scope,
          outcome: code === 'mcp_prompt_rate_limited' ? 'rate_limited' : 'error',
          errorCode: code,
          timestamp: ts(),
        });
        return { content: [{ type: 'text' as const, text: code }], isError: true };
      }
    }
    if (toolName === PROJECT_ANALYSIS_TOOL.name) {
      const failure = async (code: string) => {
        await emitAudit({
          tool: toolName,
          ...scope,
          outcome: code === 'mcp_sampling_rate_limited' ? 'rate_limited' : 'error',
          errorCode: code,
          timestamp: ts(),
        });
        return { content: [{ type: 'text' as const, text: code }], isError: true };
      };
      if (!samplingEnabled()) return failure('mcp_sampling_not_enabled');
      if (Date.now() - windowStartedAt >= 60_000) { windowStartedAt = Date.now(); windowCalls = 0; }
      if (samplingBusy || windowCalls >= 6) return failure('mcp_sampling_rate_limited');
      samplingBusy = true;
      windowCalls++;
      try {
        const result = await analyzeProjectWithClient(rawArgs, {
          zk: config.zk,
          allowedProjects: config.samplingProjects ?? [],
          readEdges: edgeReader,
          sample: async params => {
            // SDK 1.32.1 ignores cancellation for outbound request id 0.
            // Reserve that first id for a bounded, data-free liveness ping;
            // sampling then has a cancellable id (regression-tested via SDK).
            await server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 5_000, signal: extra.signal });
            return server.createMessage(params, { timeout: 30_000, signal: extra.signal });
          },
        });
        await emitAudit({ tool: toolName, ...scope, outcome: 'ok', timestamp: ts() });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: false };
      } catch (error) {
        // Never echo a DB/SDK/provider error, context, keys or client response.
        const code = error instanceof Error && /^mcp_sampling_[a-z_]+$/.test(error.message)
          ? error.message : 'mcp_sampling_unavailable';
        return failure(code);
      } finally {
        samplingBusy = false;
      }
    }

    // A4: base ZK tools (zk.getNode, zk.listNodes, zk.expandSubgraph) share
    // the same session-local read ceiling and structured audit trail.
    let response: Awaited<ReturnType<typeof handleMcpRequest>>;
    try {
      response = await withContextBudget(async () => {
        const allowedTenantIds = await getAllowedTenants();
        return handleMcpRequest(
          {
            jsonrpc: '2.0',
            id: 0,
            method: 'tools/call',
            params: {
              name: toolName,
              arguments: rawArgs,
            },
          },
          { allowedTenantIds, adapter: config.zk },
        );
      });
    } catch (error) {
      const code = safeContextError(error);
      await emitAudit({
        tool: toolName,
        ...scope,
        outcome: code === 'mcp_prompt_rate_limited' ? 'rate_limited' : 'error',
        errorCode: code,
        timestamp: ts(),
      });
      return {
        content: [{ type: 'text' as const, text: code }],
        isError: true,
      };
    }

    if (response.error) {
      await emitAudit({
        tool: toolName,
        ...scope,
        outcome: 'error',
        errorCode: String(response.error.code),
        timestamp: ts(),
      });
      return {
        content: [{ type: 'text', text: response.error.message }],
        isError: true,
      };
    }

    // Codex P2 fix (PR #268 follow-up, 2026-05-15): `handleMcpRequest` para
    // tools/call YA devuelve el MCP envelope `{content: [...], isError}` en
    // su `.result`. Antes lo re-wrapeábamos en otro `content[0].text` con
    // JSON.stringify del envelope completo → clientes recibían el envelope
    // nested y tenían que unwrap dos veces para leer el payload.
    // Ahora pasamos el envelope tal cual viene del server core.
    const result = response.result as
      | { content: Array<{ type: string; text?: string }>; isError?: boolean }
      | undefined;
    if (result && Array.isArray(result.content)) {
      await emitAudit({
        tool: toolName,
        ...scope,
        outcome: result.isError ? 'error' : 'ok',
        timestamp: ts(),
      });
      return {
        content: result.content,
        isError: result.isError ?? false,
      };
    }

    await emitAudit({ tool: toolName, ...scope, outcome: 'ok', timestamp: ts() });
    // Fallback defensivo (no debería darse con el core actual, pero si una
    // futura versión cambia el shape, evitamos crash silencioso).
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response.result, null, 2),
        },
      ],
    };
  });

  // ── resources/list ─────────────────────────────────────────────────────
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: MCP_RESOURCES,
  }));

  // ── resources/read ─────────────────────────────────────────────────────
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const allowedTenantIds = await getAllowedTenants();
    const response = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 0,
        method: 'resources/read',
        params: { uri: request.params.uri },
      },
      { allowedTenantIds, adapter: config.zk },
    );

    if (response.error) {
      throw new Error(response.error.message);
    }

    const result = response.result as { mimeType?: string; text?: string } | undefined;
    return {
      contents: [
        {
          uri: request.params.uri,
          mimeType: result?.mimeType ?? 'application/json',
          text: result?.text ?? JSON.stringify(result),
        },
      ],
    };
  });

  return server;
}

export async function startStdioMcpServer(config: StdioAdapterConfig): Promise<Server> {
  // Keep importing this module free of stdin/stdout side effects.
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = createZettelkastenMcpServer(config);
  await server.connect(new StdioServerTransport());
  return server;
}
