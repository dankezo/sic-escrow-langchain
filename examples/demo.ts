import assert from "node:assert/strict";
import { createSicTools, formatMicroUsdc, type SicToolset } from "../src/index.js";
import { toLlamaIndexTools } from "../src/adapters/llamaindex.js";

/**
 * Two-agent SIC demo driven entirely through the LangChain tools.
 * Local Anvil only: the public Foundry development keys below hold no
 * value, and this script refuses any chain id other than 31337/1337
 * before loading them. No LLM API key needed - tool calls are
 * deterministic, exactly as a LangGraph tool node would invoke them.
 *
 * Run via: npm run demo   (boots Anvil, deploys mock USDC + escrow
 * with the upstream sic-escrow deploy flow, then runs this file)
 */

const RPC_URL = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
const ESCROW = process.env.SIC_ESCROW;
const USDC = process.env.SIC_USDC;
if (!ESCROW || !USDC) {
  throw new Error("SIC_ESCROW and SIC_USDC must be set (npm run demo sets them).");
}

// Public Anvil development accounts (Foundry book). Local chain only.
const POSTER = {
  address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  privateKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
} as const;
const WORKER = {
  address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  privateKey: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
} as const;
const TREASURY = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
// Public Anvil account #2, the immutable arbiter in DeployLocal.
const ARBITER = {
  address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  privateKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
} as const;

const TASK_AMOUNT_USDC = "25";
const EXPECTED_FEE = 125_000n; // 0.50% of 25 USDC, in micro-USDC
const EXPECTED_WORKER_NET = 24_875_000n;

async function invoke(toolset: SicToolset, name: string, input: Record<string, unknown>) {
  const found = toolset.tools.find((t) => t.name === name);
  assert.ok(found, `tool ${name} registered`);
  const raw = await found.invoke(input);
  return JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
}

async function balances(toolset: SicToolset) {
  const [poster, worker, treasury] = await Promise.all([
    toolset.reader.balanceOf(POSTER.address),
    toolset.reader.balanceOf(WORKER.address),
    toolset.reader.balanceOf(TREASURY),
  ]);
  return { poster, worker, treasury };
}

function printBalances(label: string, b: { poster: bigint; worker: bigint; treasury: bigint }) {
  console.log(
    `${label.padEnd(22)} poster=${formatMicroUsdc(b.poster)} USDC  ` +
      `worker=${formatMicroUsdc(b.worker)} USDC  treasury=${formatMicroUsdc(b.treasury)} USDC`,
  );
}

async function main(): Promise<void> {
  const approvals: string[] = [];
  const posterTools = await createSicTools({
    rpcUrl: RPC_URL,
    escrow: ESCROW!,
    usdc: USDC!,
    privateKey: POSTER.privateKey,
    mode: "write",
    roleProfile: "poster",
    maxTaskUsdc: "25",
    // Cumulative authorization budget: post(25) + accept(25) + post(25)
    // = 75 of the 100 cap; a fourth money decision would block.
    maxTotalUsdc: "100",
    confirmWrite: async (request) => {
      approvals.push(request.action);
      console.log(
        `operator approval    ${request.action} task=${request.taskId ?? "new"} amount=${request.amountUsdc ?? "?"} USDC digest=${request.approvalDigest.slice(0, 18)}... -> approved`,
      );
      return { approved: true, approvalDigest: request.approvalDigest };
    },
  });
  const chainId = posterTools.reader.chainId;
  if (chainId !== 31337 && chainId !== 1337) {
    throw new Error(`Demo uses public Anvil keys and only runs locally. Refusing chain id ${chainId}.`);
  }
  const workerTools = await createSicTools({
    rpcUrl: RPC_URL,
    escrow: ESCROW!,
    usdc: USDC!,
    privateKey: WORKER.privateKey,
    mode: "write",
    roleProfile: "worker",
    maxTaskUsdc: "25",
  });
  // Second framework over the same core: the worker agent speaks
  // LlamaIndex FunctionTool, the poster LangChain.
  const workerLlama = toLlamaIndexTools(workerTools);
  const invokePlain = async (name: string, input: Record<string, unknown>) => {
    const found = workerLlama.find((t) => t.metadata.name === name);
    assert.ok(found, `LlamaIndex tool ${name} registered`);
    return JSON.parse(String(await found.call(input)));
  };
  // A third, read-only toolset proves the default safety posture.
  const readOnlyTools = await createSicTools({ rpcUrl: RPC_URL, escrow: ESCROW!, usdc: USDC! });
  assert.deepEqual(
    readOnlyTools.tools.map((t) => t.name),
    ["sic_quote", "sic_list_tasks", "sic_read_task", "sic_verify_submission", "sic_preview_resolve", "sic_audit_trail"],
    "read-only default registers no write tools",
  );
  console.log(`Chain ${chainId} (local Anvil), escrow ${ESCROW}, mock USDC ${USDC}`);
  console.log(`Read-only default tools: ${readOnlyTools.tools.map((t) => t.name).join(", ")}`);

  const before = await balances(posterTools);
  printBalances("Balances before", before);
  assert.equal(before.worker, 0n, "worker starts at 0");
  assert.equal(before.treasury, 0n, "treasury starts at 0");

  const quote = await invoke(posterTools, "sic_quote", { amountUsdc: TASK_AMOUNT_USDC });
  console.log(`sic_quote            fee=${quote.feeUsdc} USDC workerNet=${quote.workerNetUsdc} USDC`);
  assert.equal(quote.feeUsdc, formatMicroUsdc(EXPECTED_FEE));
  assert.equal(quote.workerNetUsdc, formatMicroUsdc(EXPECTED_WORKER_NET));

  const posted = await invoke(posterTools, "sic_post_task", {
    amountUsdc: TASK_AMOUNT_USDC,
    deadlineHours: 24,
    spec: "Write a two-sentence status report on the SIC escrow.",
  });
  console.log(`sic_post_task        taskId=${posted.taskId} tx=${posted.txHash}`);
  const afterPost = await balances(posterTools);
  printBalances("After post", afterPost);
  assert.equal(before.poster - afterPost.poster, 25_000_000n, "poster funded exactly 25 USDC");

  const open = await invokePlain("sic_list_tasks", { status: "Open" });
  assert.equal(open.count, 1, "worker sees exactly one open task");
  assert.equal(open.tasks[0].taskId, posted.taskId);
  console.log(`sic_list_tasks       worker sees open task ${open.tasks[0].taskId} (${open.tasks[0].amountUsdc} USDC)`);

  const claimed = await invokePlain("sic_claim_task", { taskId: posted.taskId });
  console.log(`sic_claim_task       tx=${claimed.txHash}`);

  const resultText =
    "SIC locks USDC until the poster accepts. On acceptance the worker is paid minus a 0.50% fee.";
  const submitted = await invokePlain("sic_submit_result", {
    taskId: posted.taskId,
    result: resultText,
  });
  console.log(`sic_submit_result    tx=${submitted.txHash}`);

  // Verification-before-accept: a tampered expected result must block
  // the payout and send nothing; the exact result must pass.
  const expectations = {
    expectedPoster: POSTER.address,
    expectedWorker: WORKER.address,
    expectedAmountUsdc: TASK_AMOUNT_USDC,
    expectedSpec: "Write a two-sentence status report on the SIC escrow.",
    evidenceUri: "https://example.invalid/sic-demo-evidence",
  };
  const blocked = await invoke(posterTools, "sic_accept_task", {
    taskId: posted.taskId,
    ...expectations,
    expectedResult: "tampered result",
  });
  assert.equal(blocked.blocked, true, "tampered result blocks accept");
  assert.equal(blocked.executed, false, "blocked accept sends nothing");
  console.log(
    `sic_accept_task      BLOCKED on tampered result (${blocked.verification.failures.join("; ")})`,
  );

  const accepted = await invoke(posterTools, "sic_accept_task", {
    taskId: posted.taskId,
    ...expectations,
    expectedResult: resultText,
  });
  assert.equal(accepted.executed, true, "verified accept executes");
  console.log(`sic_accept_task      tx=${accepted.txHash} (verification passed)`);

  const audit = await invoke(posterTools, "sic_audit_trail", {});
  assert.equal(audit.valid, true, "audit trail hash-chain verifies");
  console.log(
    `sic_audit_trail      ${audit.checked} records, valid=${audit.valid}, head=${audit.headHash.slice(0, 18)}...`,
  );

  const after = await balances(posterTools);
  printBalances("Balances after", after);
  assert.equal(after.worker - before.worker, EXPECTED_WORKER_NET, "worker paid 24.875 USDC");
  assert.equal(after.treasury - before.treasury, EXPECTED_FEE, "treasury received 0.125 USDC fee");
  assert.equal(before.poster - after.poster, 25_000_000n, "poster spent exactly 25 USDC total");

  const finalTask = await invoke(readOnlyTools, "sic_read_task", { taskId: posted.taskId });
  assert.equal(finalTask.status, "Accepted");
  console.log(`sic_read_task        task ${finalTask.taskId} status=${finalTask.status}`);
  // Second task: dispute -> preview -> arbiter resolve at 60% worker share.
  const arbiterTools = await createSicTools({
    rpcUrl: RPC_URL, escrow: ESCROW!, usdc: USDC!,
    privateKey: ARBITER.privateKey, mode: "write", roleProfile: "arbiter", maxTaskUsdc: "25", maxTotalUsdc: "25",
  });
  const beforeDispute = await balances(posterTools);
  const posted2 = await invoke(posterTools, "sic_post_task", {
    amountUsdc: TASK_AMOUNT_USDC, deadlineHours: 24,
    spec: "Write a two-sentence status report on the SIC escrow.",
  });
  await invokePlain("sic_claim_task", { taskId: posted2.taskId });
  await invokePlain("sic_submit_result", { taskId: posted2.taskId, result: "partial draft" });
  const disputed = await invoke(posterTools, "sic_dispute_task", {
    taskId: posted2.taskId, reason: "result is a partial draft, not the spec",
  });
  assert.equal(disputed.executed, true);
  console.log(`sic_dispute_task     tx=${disputed.txHash} reasonHash=${disputed.reasonHash.slice(0, 18)}...`);
  const preview = await invoke(readOnlyTools, "sic_preview_resolve", {
    taskId: posted2.taskId, workerShareBps: 6000,
  });
  assert.equal(preview.workerNetUsdc, "14.925");
  assert.equal(preview.posterRefundUsdc, "10");
  console.log(`sic_preview_resolve  workerNet=${preview.workerNetUsdc} fee=${preview.feeUsdc} posterRefund=${preview.posterRefundUsdc}`);
  assert.ok(
    !posterTools.tools.some((t) => t.name === "sic_resolve_dispute"),
    "poster profile does not register arbiter resolve",
  );
  console.log("sic_resolve_dispute  not registered for poster profile (least privilege)");
  const resolved = await invoke(arbiterTools, "sic_resolve_dispute", {
    taskId: posted2.taskId, workerShareBps: 6000,
  });
  assert.equal(resolved.executed, true);
  console.log(`sic_resolve_dispute  tx=${resolved.txHash} (arbiter, 6000 bps)`);
  const afterDispute = await balances(posterTools);
  printBalances("After resolve", afterDispute);
  assert.equal(afterDispute.worker - beforeDispute.worker, 14_925_000n, "worker net 14.925");
  assert.equal(afterDispute.treasury - beforeDispute.treasury, 75_000n, "fee 0.075");
  assert.equal(beforeDispute.poster - afterDispute.poster, 15_000_000n, "poster net spend 15 (25 locked, 10 refunded)");
  const resolvedTask = await invoke(readOnlyTools, "sic_read_task", { taskId: posted2.taskId });
  assert.equal(resolvedTask.status, "Resolved");
  console.log(`sic_read_task        task ${resolvedTask.taskId} status=${resolvedTask.status}`);
  assert.ok(approvals.includes("postTask") && approvals.includes("acceptTask"), "approval checkpoints before fund and accept");
  console.log(`operator approvals   ${approvals.join(", ")}`);
  const budget = posterTools.spendBudget!.snapshot();
  assert.equal(budget.committedMicro, "75000000", "poster budget committed 75 USDC of authorizations");
  assert.equal(budget.uncertainMicro, "0", "no uncertain budget reservations");
  console.log(`budget               committed=75 USDC uncertain=0 headroom=25 USDC (cap 100)`);
  console.log("DEMO OK: LangChain poster + LlamaIndex worker + arbiter profile; accept and dispute/resolve settled with exact balance asserts.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
