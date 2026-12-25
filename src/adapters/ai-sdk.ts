import { jsonSchema, tool } from "ai";
import { describeSicTools } from "../core.js";
import { createSicTools, type SicToolsOptions, type SicToolset } from "../tools.js";

/**
 * Vercel AI SDK adapter (the tool shape Cloudflare Agents builds on)
 * over the shared SIC core. Returns a ToolSet keyed by tool name.
 */
export function toAiSdkTools(toolset: SicToolset) {
  return Object.fromEntries(
    describeSicTools(toolset).map((d) => [
      d.name,
      tool({
        description: d.description,
        inputSchema: jsonSchema<Record<string, unknown>>(d.parameters as never),
        execute: async (args: Record<string, unknown>) => JSON.parse(await d.invoke(args ?? {})),
      }),
    ]),
  );
}

export async function createSicAiSdkTools(options: SicToolsOptions) {
  const toolset = await createSicTools(options);
  return { tools: toAiSdkTools(toolset), toolset };
}
