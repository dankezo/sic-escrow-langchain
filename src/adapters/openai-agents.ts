import { tool } from "@openai/agents";
import { describeSicTools } from "../core.js";
import { createSicTools, type SicToolsOptions, type SicToolset } from "../tools.js";

/** OpenAI Agents SDK (TypeScript) adapter over the shared SIC core. */
export function toOpenAiAgentTools(toolset: SicToolset) {
  return describeSicTools(toolset).map((d) =>
    tool({
      name: d.name,
      description: d.description,
      // JSON Schema parameters; strict mode off because several
      // fields are optional by design (verification expectations).
      parameters: { ...d.parameters, additionalProperties: false } as never,
      strict: false,
      execute: async (args: Record<string, unknown>) => d.invoke(args ?? {}),
    }),
  );
}

export async function createSicOpenAiAgentTools(options: SicToolsOptions) {
  const toolset = await createSicTools(options);
  return { tools: toOpenAiAgentTools(toolset), toolset };
}
