import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { createSicTools } from "../src/index.js";

/**
 * LangGraph wiring example. The tools drop into createReactAgent (or
 * any LangGraph ToolNode) unchanged. Bring your own chat model; this
 * file is not run by the demo because it needs an LLM API key.
 *
 * Safety: tools default to read-only. Pass mode: "dry-run" to let the
 * agent plan writes without sending, or mode: "write" with a private
 * key to let it transact. Base mainnet is refused unless
 * SIC_MAINNET=true.
 */
export async function buildSicAgent(
  llm: Parameters<typeof createReactAgent>[0]["llm"],
): Promise<ReturnType<typeof createReactAgent>> {
  const { tools } = await createSicTools({
    rpcUrl: process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545",
    escrow: process.env.SIC_ESCROW ?? "0x0000000000000000000000000000000000000000",
    usdc: process.env.SIC_USDC ?? "0x0000000000000000000000000000000000000000",
    // privateKey: process.env.SIC_PRIVATE_KEY,
    // mode: "dry-run",
  });
  return createReactAgent({ llm, tools });
}
