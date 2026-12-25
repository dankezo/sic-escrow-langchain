import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createSicTools, type SicToolsOptions, type SicToolset } from "../tools.js";

/**
 * MCP server adapter over the shared SIC core. Register the tools on
 * an McpServer; the caller connects a transport (stdio, HTTP, or
 * InMemoryTransport in tests). Safety policy is the core's:
 * read-only by default, dry-run sends nothing, mainnet refused
 * unless explicitly opted in.
 */
export function registerSicMcpTools(server: McpServer, toolset: SicToolset): McpServer {
  for (const t of toolset.tools) {
    const shape = (t.schema as { shape?: Record<string, unknown> }).shape ?? {};
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: shape as never },
      (async (args: Record<string, unknown>) => {
        const raw = await t.invoke(args ?? {});
        return { content: [{ type: "text" as const, text: typeof raw === "string" ? raw : JSON.stringify(raw) }] };
      }) as never,
    );
  }
  return server;
}

export async function createSicMcpServer(
  options: SicToolsOptions,
  serverInfo: { name: string; version: string } = { name: "sic-escrow-langchain", version: "0.2.0" },
) {
  const toolset = await createSicTools(options);
  const server = registerSicMcpTools(new McpServer(serverInfo), toolset);
  return { server, toolset };
}
