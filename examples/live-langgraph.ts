import assert from "node:assert/strict";
import { ChatOpenAI } from "@langchain/openai";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { createSicTools, formatMicroUsdc, type SicToolset } from "../src/index.js";

/**
 * Recorded live-LLM LangGraph run.
 *
 * Setup (post/claim/submit) is deterministic; the decision step is a
 * real chat model driving a LangGraph ReAct agent with the poster
 * write tools: read the task, verify the submission, accept only if
 * verification passes, then export the audit trail. The script
 * asserts the on-chain outcome and exact balances, and prints a
 * redacted transcript (tool names, args, results, final answer).
 *
 * Env: SIC_RPC_URL, SIC_ESCROW, SIC_USDC (scripts/live-demo.sh sets
 * them against local Anvil), LLM_API_KEY, LLM_MODEL, optional
 * LLM_BASE_URL for any OpenAI-compatible endpoint. The API key is
 * read from the environment and never printed.
 */
const RPC_URL = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
const ESCROW = process.env.SIC_ESCROW;
const USDC = process.env.SIC_USDC;
const LLM_MODEL = process.env.LLM_MODEL;
if (!ESCROW || !USDC) throw new Error("SIC_ESCROW and SIC_USDC must be set.");
if (!process.env.LLM_API_KEY) throw new Error("LLM_API_KEY must be set (never printed).");
if (!LLM_MODEL) throw new Error("LLM_MODEL must be set.");

const POSTER = {
  address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  privateKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
} as const;
const WORKER = {
  address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  privateKey: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
} as const;
const SPEC = "Write a two-sentence status report on the SIC escrow.";
const RESULT = "SIC locks USDC until the poster accepts. On acceptance the worker is paid minus a 0.50% fee.";

async function invoke(toolset: SicToolset, name: string, input: Record<string, unknown>) {
  const found = toolset.tools.find((t) => t.name === name);
  assert.ok(found, `tool ${name} registered`);
  const raw = await found.invoke(input);
  return JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
}

async function main(): Promise<void> {
  const posterTools = await createSicTools({
    rpcUrl: RPC_URL, escrow: ESCROW!, usdc: USDC!,
    privateKey: POSTER.privateKey, mode: "write",
  });
  const chainId = posterTools.reader.chainId;
  if (chainId !== 31337 && chainId !== 1337) {
    throw new Error(`Live demo uses public Anvil keys and only runs locally. Refusing chain id ${chainId}.`);
  }
  const workerTools = await createSicTools({
    rpcUrl: RPC_URL, escrow: ESCROW!, usdc: USDC!,
    privateKey: WORKER.privateKey, mode: "write",
  });

  const workerBefore = await posterTools.reader.balanceOf(WORKER.address);
  const posted = await invoke(posterTools, "sic_post_task", {
    amountUsdc: "25", deadlineHours: 24, spec: SPEC,
  });
  await invoke(workerTools, "sic_claim_task", { taskId: posted.taskId });
  await invoke(workerTools, "sic_submit_result", { taskId: posted.taskId, result: RESULT });
  console.log(`setup: task ${posted.taskId} posted, claimed, submitted (deterministic)`);

  const llm = new ChatOpenAI({
    model: LLM_MODEL,
    apiKey: process.env.LLM_API_KEY,
    temperature: 0,
    maxRetries: 1,
    timeout: 120_000,
    configuration: process.env.LLM_BASE_URL ? { baseURL: process.env.LLM_BASE_URL } : undefined,
  });
  const agent = createReactAgent({ llm, tools: posterTools.tools });
  const prompt = [
    `You are the poster agent for SIC escrow task ${posted.taskId}.`,
    `Expected poster ${POSTER.address}, expected worker ${WORKER.address}, expected amount 25 USDC.`,
    `Expected spec: ${JSON.stringify(SPEC)}`,
    `Expected result: ${JSON.stringify(RESULT)}`,
    "Do exactly this, in order, using tools:",
    `1. Call sic_read_task for task ${posted.taskId}.`,
    "2. Call sic_verify_submission with the expected poster, worker, amount, spec and result above.",
    "3. Only if verification ok is true, call sic_accept_task with the same expectations. If verification fails, do not accept.",
    "4. Call sic_audit_trail and report whether it is valid.",
    "Then answer with one short paragraph: task status, verification result, accept tx hash if any, audit validity.",
  ].join("\n");

  console.log(`live LLM: model=${LLM_MODEL} baseURL=${process.env.LLM_BASE_URL ?? "https://api.openai.com/v1"}`);
  const run = await agent.invoke(
    { messages: [{ role: "user", content: prompt }] },
    { recursionLimit: 25 },
  );

  const transcript: string[] = [];
  for (const message of run.messages) {
    const type = message.getType();
    const toolCalls = (message as { tool_calls?: Array<{ name: string; args: unknown }> }).tool_calls;
    if (toolCalls?.length) {
      for (const call of toolCalls) {
        transcript.push(`tool_call ${call.name} ${JSON.stringify(call.args)}`);
      }
    } else if (type === "tool") {
      transcript.push(`tool_result ${(message as { name?: string }).name ?? ""} ${String(message.content).slice(0, 400)}`);
    } else if (type === "ai" && String(message.content).trim()) {
      transcript.push(`assistant ${String(message.content).slice(0, 600)}`);
    }
  }
  console.log("--- transcript (redacted, truncated) ---");
  for (const line of transcript) console.log(line);
  console.log("--- end transcript ---");

  const task = await invoke(posterTools, "sic_read_task", { taskId: posted.taskId });
  const workerAfter = await posterTools.reader.balanceOf(WORKER.address);
  console.log(`final: task ${posted.taskId} status=${task.status} workerDelta=${formatMicroUsdc(workerAfter - workerBefore)} USDC auditValid=${posterTools.auditTrail.verify().valid} auditRecords=${posterTools.auditTrail.records.length}`);
  assert.equal(task.status, "Accepted", "agent accepted the verified task");
  assert.equal(workerAfter - workerBefore, 24_875_000n, "worker paid exactly 24.875 USDC");
  assert.equal(posterTools.auditTrail.verify().valid, true);
  console.log("LIVE LLM OK: LangGraph agent verified and accepted with exact balance assert.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
