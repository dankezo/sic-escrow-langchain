import assert from "node:assert/strict";
import { createSicTools, formatMicroUsdc, type SicToolset } from "../src/index.js";

/**
 * Base Sepolia (84532) end-to-end run through the LangChain tools.
 * Testnet only: refuses every other chain id. Keys come from the
 * environment and are never printed. Amounts are small (2 + 2 mock
 * USDC) and balances are asserted exactly.
 *
 * Env: SIC_RPC_URL, SIC_ESCROW, SIC_USDC, SIC_POSTER_KEY,
 * SIC_WORKER_KEY, SIC_ARBITER_KEY, SIC_TREASURY (address).
 */
const RPC_URL = process.env.SIC_RPC_URL ?? "https://sepolia.base.org";
const { SIC_ESCROW, SIC_USDC, SIC_POSTER_KEY, SIC_WORKER_KEY, SIC_ARBITER_KEY, SIC_TREASURY } = process.env;
if (!SIC_ESCROW || !SIC_USDC || !SIC_POSTER_KEY || !SIC_WORKER_KEY || !SIC_ARBITER_KEY || !SIC_TREASURY) {
  throw new Error("SIC_ESCROW, SIC_USDC, SIC_POSTER_KEY, SIC_WORKER_KEY, SIC_ARBITER_KEY, SIC_TREASURY must be set.");
}

async function invoke(toolset: SicToolset, name: string, input: Record<string, unknown>) {
  const found = toolset.tools.find((t) => t.name === name);
  assert.ok(found, `tool ${name} registered`);
  const raw = await found.invoke(input);
  const out = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  console.log(`${name} ${JSON.stringify(out).slice(0, 300)}`);
  return out;
}

async function main(): Promise<void> {
  const mk = (privateKey: string) =>
    createSicTools({ rpcUrl: RPC_URL, escrow: SIC_ESCROW!, usdc: SIC_USDC!, privateKey, mode: "write" });
  const poster = await mk(SIC_POSTER_KEY!);
  assert.equal(poster.reader.chainId, 84532, "Base Sepolia only");
  const worker = await mk(SIC_WORKER_KEY!);
  const arbiter = await mk(SIC_ARBITER_KEY!);
  const posterAddr = poster.client!.account;
  const workerAddr = worker.client!.account;
  const treasury = SIC_TREASURY as `0x${string}`;
  const config = await poster.reader.readConfig();
  console.log(`chain 84532 escrow ${SIC_ESCROW} usdc ${SIC_USDC} version ${config.version} arbiter ${config.arbiter} feeBps ${config.feeBps}`);
  assert.equal(config.arbiter.toLowerCase(), arbiter.client!.account.toLowerCase());

  const bal = async () => ({
    poster: await poster.reader.balanceOf(posterAddr),
    worker: await poster.reader.balanceOf(workerAddr),
    treasury: await poster.reader.balanceOf(treasury),
  });
  const print = (label: string, b: Awaited<ReturnType<typeof bal>>) =>
    console.log(`${label} poster=${formatMicroUsdc(b.poster)} worker=${formatMicroUsdc(b.worker)} treasury=${formatMicroUsdc(b.treasury)} USDC`);
  const before = await bal();
  print("before", before);

  // Task 1: post -> assign -> submit -> verify -> accept (2 USDC).
  const spec = "Write a two-sentence status report on the SIC escrow.";
  const result = "SIC locks USDC until the poster accepts. On acceptance the worker is paid minus a 0.50% fee.";
  const posted = await invoke(poster, "sic_post_task", { amountUsdc: "2", deadlineHours: 24, spec });
  await invoke(poster, "sic_assign_worker", { taskId: posted.taskId, worker: workerAddr });
  await invoke(worker, "sic_submit_result", { taskId: posted.taskId, result });
  const expectations = {
    expectedPoster: posterAddr, expectedWorker: workerAddr,
    expectedAmountUsdc: "2", expectedSpec: spec, expectedResult: result,
  };
  const verification = await invoke(poster, "sic_verify_submission", { taskId: posted.taskId, ...expectations });
  assert.equal(verification.ok, true);
  const accepted = await invoke(poster, "sic_accept_task", { taskId: posted.taskId, ...expectations });
  assert.equal(accepted.executed, true);
  const mid = await bal();
  print("after accept", mid);
  assert.equal(mid.worker - before.worker, 1_990_000n, "worker +1.99");
  assert.equal(mid.treasury - before.treasury, 10_000n, "treasury +0.01");

  // Task 2: post -> claim -> submit -> dispute -> preview -> resolve 60%.
  const posted2 = await invoke(poster, "sic_post_task", { amountUsdc: "2", deadlineHours: 24, spec });
  await invoke(worker, "sic_claim_task", { taskId: posted2.taskId });
  await invoke(worker, "sic_submit_result", { taskId: posted2.taskId, result: "partial draft" });
  const disputed = await invoke(poster, "sic_dispute_task", {
    taskId: posted2.taskId, reason: "result is a partial draft, not the spec",
  });
  assert.equal(disputed.executed, true);
  const preview = await invoke(poster, "sic_preview_resolve", { taskId: posted2.taskId, workerShareBps: 6000 });
  assert.equal(preview.workerNetUsdc, "1.194");
  assert.equal(preview.posterRefundUsdc, "0.8");
  const blocked = await invoke(poster, "sic_resolve_dispute", { taskId: posted2.taskId, workerShareBps: 6000 });
  assert.equal(blocked.blocked, true, "non-arbiter resolve blocked");
  const resolved = await invoke(arbiter, "sic_resolve_dispute", { taskId: posted2.taskId, workerShareBps: 6000 });
  assert.equal(resolved.executed, true);
  const after = await bal();
  print("after resolve", after);
  assert.equal(after.worker - mid.worker, 1_194_000n, "worker +1.194");
  assert.equal(after.treasury - mid.treasury, 6_000n, "treasury +0.006");
  assert.equal(mid.poster - after.poster, 1_200_000n, "poster net spend 1.2 on task 2");

  const audit = await invoke(poster, "sic_audit_trail", {});
  assert.equal(audit.valid, true);
  const t1 = await invoke(poster, "sic_read_task", { taskId: posted.taskId });
  const t2 = await invoke(poster, "sic_read_task", { taskId: posted2.taskId });
  assert.equal(t1.status, "Accepted");
  assert.equal(t2.status, "Resolved");
  console.log(`tasks ${posted.taskId}=Accepted ${posted2.taskId}=Resolved auditRecords=${audit.checked} valid=${audit.valid}`);
  console.log("BASE SEPOLIA OK: accept + dispute/resolve settled with exact balance asserts.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
