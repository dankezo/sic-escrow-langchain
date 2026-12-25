import { tool, type FunctionTool } from "llamaindex";
import { describeSicTools } from "../core.js";
import { createSicTools, type SicToolsOptions, type SicToolset } from "../tools.js";

/**
 * LlamaIndex.TS adapter over the shared SIC core. Each descriptor
 * becomes a real LlamaIndex FunctionTool; the JSON Schema from the
 * core is the tool metadata parameters, and execution delegates to
 * the same safety-gated handler every other adapter uses.
 */
export function toLlamaIndexTools(
  toolset: SicToolset,
): FunctionTool<Record<string, unknown>, string>[] {
  return describeSicTools(toolset).map((d) =>
    tool({
      name: d.name,
      description: d.description,
      parameters: d.parameters,
      execute: async (args: unknown) =>
        d.invoke((args ?? {}) as Record<string, unknown>),
    }) as FunctionTool<Record<string, unknown>, string>,
  );
}

export async function createSicLlamaIndexTools(options: SicToolsOptions) {
  const toolset = await createSicTools(options);
  return { tools: toLlamaIndexTools(toolset), toolset };
}
