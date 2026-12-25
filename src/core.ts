import { toJsonSchema } from "@langchain/core/utils/json_schema";
import type { SicToolset } from "./tools.js";

/**
 * Framework-agnostic core surface.
 *
 * One source of truth: createSicTools() builds the handlers with the
 * safety policy (read-only default, dry-run, mainnet gate,
 * verification-before-payout, audit trail). Every framework adapter
 * in src/adapters/ wraps these same tool definitions, so behavior
 * cannot drift between LangChain, OpenAI Agents, MCP and AI SDK.
 */
export type SicToolDescriptor = {
  name: string;
  description: string;
  /** JSON Schema for the tool arguments. */
  parameters: Record<string, unknown>;
  /** Invoke the shared handler; returns the structured JSON string. */
  invoke: (args: Record<string, unknown>) => Promise<string>;
};

export function describeSicTools(toolset: SicToolset): SicToolDescriptor[] {
  return toolset.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toJsonSchema(t.schema) as Record<string, unknown>,
    invoke: async (args) => {
      const raw = await t.invoke(args);
      return typeof raw === "string" ? raw : JSON.stringify(raw);
    },
  }));
}

export { createSicTools, createSicToolsFromClients } from "./tools.js";
export type {
  SicRoleProfile,
  SicToolset,
  SicToolsMode,
  SicToolsOptions,
  SicWriteConfirmationHook,
  SicWriteConfirmationRequest,
} from "./tools.js";
