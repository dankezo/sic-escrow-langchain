import { describeSicTools, type SicToolDescriptor } from "../core.js";
import { createSicTools, type SicToolsOptions, type SicToolset } from "../tools.js";

/**
 * Plain function-calling adapter: OpenAI-compatible `tools` array
 * plus an executor, for any agent runtime that speaks chat
 * completions tool calls (including local models).
 */
export function toPlainFunctionTools(toolset: SicToolset) {
  const descriptors = describeSicTools(toolset);
  return {
    tools: descriptors.map((d) => ({
      type: "function" as const,
      function: { name: d.name, description: d.description, parameters: d.parameters },
    })),
    execute: async (name: string, args: Record<string, unknown>): Promise<string> => {
      const found: SicToolDescriptor | undefined = descriptors.find((d) => d.name === name);
      if (!found) throw new Error(`Unknown SIC tool: ${name}`);
      return found.invoke(args ?? {});
    },
  };
}

export async function createSicPlainTools(options: SicToolsOptions) {
  const toolset = await createSicTools(options);
  return { ...toPlainFunctionTools(toolset), toolset };
}
