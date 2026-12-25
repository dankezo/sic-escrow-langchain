import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashPayload, type SicClient, type SicReader, type TaskView } from "sic-escrow-mcp";
import {
  assertChainAllowed,
  createSicToolsFromClients,
  formatMicroUsdc,
  parseUsdc,
} from "../src/tools.js";
import { AuditTrail, verifyAuditTrail } from "../src/audit.js";
import { verifySubmission } from "../src/verification.js";

const POSTER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as const;
const WORKER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as const;
const ARBITER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
const HASH = `0x${"ab".repeat(32)}` as const;
const SPEC = "Write a two-sentence status report on the SIC escrow.";
const RESULT = "SIC locks USDC until the poster accepts.";

function task(id: bigint, statusName: string): TaskView {
  return {
    id,
    poster: POSTER,
    worker: WORKER,
    amount: 25_000_000n,
    deadline: 1_800_000_000n,
    postedAt: 1_700_000_000n,
    submittedAt: statusName === "Submitted" ? 1_700_100_000n : 0n,
    feeBpsSnapshot: 50,
    status: { Open: 1, Assigned: 2, Submitted: 3, Disputed: 4 }[statusName] ?? 5,
    statusName,
    specHash: hashPayload(SPEC),
    resultHash: hashPayload(RESULT),
    disputeReasonHash: HASH,
  };
}

function mockReader(chainId = 31337, taskStatus = "Open"): SicReader {
  return {
    chainId,
    escrow: POSTER,
    usdc: WORKER,
    readConfig: async () => ({
      chainId, usdc: WORKER, escrow: POSTER, feeRecipient: ARBITER, arbiter: ARBITER,
      feeBps: 50, maxFeeBps: 100, reviewWindow: 86400n, newTasksPaused: false,
      nextTaskId: 3n, totalEscrowed: 0n, version: "test", maxTaskAmount: 100_000_000n,
      maxTotalEscrowed: 1_000_000_000n, mainnetEnabled: false,
    }),
    readTask: async (id) => task(id, taskStatus),
    listTasks: async () => [task(1n, "Open"), task(2n, "Accepted")],
    balanceOf: async () => 0n,
    allowanceOf: async () => 0n,
    decimals: async () => 6,
    symbol: async () => "USDC",
    format: async (amount) => formatMicroUsdc(amount),
    // 0.50% fee, matching the deployed SIC config.
    quoteFee: async (amount) => {
      const fee = (amount * 50n) / 10_000n;
      return { fee, workerNet: amount - fee };
    },
    previewRelease: async () => ({ workerNet: 0n, fee: 0n, posterRefund: 0n }),
    previewResolve: async (_id, bps) => {
      const workerGross = (25_000_000n * BigInt(bps)) / 10_000n;
      const fee = (workerGross * 50n) / 10_000n;
      return { workerGross, fee, workerNet: workerGross - fee, posterRefund: 25_000_000n - workerGross };
    },
  };
}

function mockClient(calls: string[], taskStatus = "Submitted", account: typeof POSTER | typeof WORKER | typeof ARBITER = POSTER): SicClient {
  const reader = mockReader(31337, taskStatus);
  const tx = async (name: string) => {
    calls.push(name);
    return { hash: HASH };
  };
  return {
    ...reader,
    account,
    postTask: async () => {
      calls.push("postTask");
      return { hash: HASH, taskId: 7n };
    },
    postAndAssign: async () => ({ hash: HASH, taskId: 7n }),
    claimTask: () => tx("claimTask"),
    assignWorker: () => tx("assignWorker"),
    submitResult: () => tx("submitResult"),
    acceptTask: () => tx("acceptTask"),
    disputeTask: () => tx("disputeTask"),
    resolveDispute: () => tx("resolveDispute"),
    refundTask: () => tx("refundTask"),
    cancelTask: () => tx("cancelTask"),
    finalizeTask: () => tx("finalizeTask"),
  };
}

function toolNamed(toolset: ReturnType<typeof createSicToolsFromClients>, name: string) {
  const found = toolset.tools.find((t) => t.name === name);
  assert.ok(found, `tool ${name} must be registered`);
  return found;
}

test("parseUsdc parses exact decimals and rejects junk", () => {
  assert.equal(parseUsdc("25"), 25_000_000n);
  assert.equal(parseUsdc("24.875"), 24_875_000n);
  assert.equal(parseUsdc("0.000001"), 1n);
  assert.throws(() => parseUsdc("0"), /greater than zero/);
  assert.throws(() => parseUsdc("-5"), /Invalid USDC amount/);
  assert.throws(() => parseUsdc("1.1234567"), /Invalid USDC amount/);
  assert.throws(() => parseUsdc("abc"), /Invalid USDC amount/);
  assert.equal(formatMicroUsdc(24_875_000n), "24.875");
  assert.equal(formatMicroUsdc(25_000_000n), "25");
});

test("mainnet gate refuses 8453 without explicit opt-in", () => {
  assert.throws(() => assertChainAllowed(8453, false), /Refusing Base mainnet/);
  assert.doesNotThrow(() => assertChainAllowed(8453, true));
  assert.doesNotThrow(() => assertChainAllowed(31337, false));
  assert.doesNotThrow(() => assertChainAllowed(84532, false));
  assert.throws(
    () => createSicToolsFromClients({ reader: mockReader(8453), allowMainnet: false }),
    /Refusing Base mainnet/,
  );
});

test("read-only is the default and registers no write tools", () => {
  const toolset = createSicToolsFromClients({ reader: mockReader() });
  assert.equal(toolset.mode, "read-only");
  assert.deepEqual(
    toolset.tools.map((t) => t.name),
    ["sic_quote", "sic_list_tasks", "sic_read_task", "sic_verify_submission", "sic_preview_resolve", "sic_audit_trail"],
  );
});

test("quote returns exact fee math as structured JSON", async () => {
  const toolset = createSicToolsFromClients({ reader: mockReader() });
  const out = JSON.parse(await toolNamed(toolset, "sic_quote").invoke({ amountUsdc: "25" }));
  assert.deepEqual(out, { amountUsdc: "25", feeUsdc: "0.125", workerNetUsdc: "24.875" });
});

test("list_tasks filters by status", async () => {
  const toolset = createSicToolsFromClients({ reader: mockReader() });
  const all = JSON.parse(await toolNamed(toolset, "sic_list_tasks").invoke({}));
  assert.equal(all.count, 2);
  const open = JSON.parse(await toolNamed(toolset, "sic_list_tasks").invoke({ status: "Open" }));
  assert.equal(open.count, 1);
  assert.equal(open.tasks[0].taskId, "1");
  assert.equal(open.tasks[0].amountUsdc, "25");
});

test("dry-run registers write tools but sends nothing", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(),
    client: mockClient(calls),
    mode: "dry-run",
  });
  assert.equal(toolset.tools.length, 16);
  const out = JSON.parse(
    await toolNamed(toolset, "sic_post_task").invoke({
      amountUsdc: "25",
      deadlineHours: 24,
      spec: "Write a report",
    }),
  );
  assert.equal(out.dryRun, true);
  assert.equal(out.action, "postTask");
  assert.deepEqual(calls, [], "dry-run must not call the signing client");
});

test("write mode calls the SDK client and returns tx hash", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(),
    client: mockClient(calls),
    mode: "write",
  });
  const posted = JSON.parse(
    await toolNamed(toolset, "sic_post_task").invoke({
      amountUsdc: "25",
      deadlineHours: 24,
      spec: "Write a report",
    }),
  );
  assert.equal(posted.dryRun, false);
  assert.equal(posted.taskId, "7");
  assert.equal(posted.txHash, HASH);
  const claimed = JSON.parse(await toolNamed(toolset, "sic_claim_task").invoke({ taskId: "7" }));
  assert.equal(claimed.txHash, HASH);
  assert.deepEqual(calls, ["postTask", "claimTask"]);
});

test("write mode without a signing client fails closed", () => {
  assert.throws(
    () => createSicToolsFromClients({ reader: mockReader(), mode: "write" }),
    /requires a signing client/,
  );
});

const GOOD_EXPECTATIONS = {
  expectedPoster: POSTER,
  expectedWorker: WORKER,
  expectedAmountUsdc: "25",
  expectedDeadline: "1800000000",
  expectedSpec: SPEC,
  expectedResult: RESULT,
  evidenceUri: "https://example.invalid/evidence/1",
};

test("verification passes only with matching parties, amount and result hash", () => {
  const submitted = task(1n, "Submitted");
  const ok = verifySubmission(submitted, {
    expectedPoster: POSTER,
    expectedWorker: WORKER,
    expectedAmountMicro: 25_000_000n,
    expectedDeadline: 1_800_000_000n,
    expectedSpec: SPEC,
    expectedResult: RESULT,
  });
  assert.equal(ok.ok, true, ok.failures.join("; "));
  const wrongResult = verifySubmission(submitted, { expectedResult: "different result" });
  assert.equal(wrongResult.ok, false);
  assert.match(wrongResult.failures.join(" "), /result-hash-matches/);
  const noAnchor = verifySubmission(submitted, {});
  assert.equal(noAnchor.ok, false);
  assert.match(noAnchor.failures.join(" "), /evidence-anchor-present/);
  const notSubmitted = verifySubmission(task(1n, "Open"), { expectedResult: RESULT });
  assert.equal(notSubmitted.ok, false);
  assert.match(notSubmitted.failures.join(" "), /status-submitted/);
});

test("accept is blocked fail-closed on mismatch and sends nothing", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(31337, "Submitted"),
    client: mockClient(calls),
    mode: "write",
  });
  const blocked = JSON.parse(
    await toolNamed(toolset, "sic_accept_task").invoke({
      taskId: "1",
      ...GOOD_EXPECTATIONS,
      expectedResult: "tampered result",
    }),
  );
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.executed, false);
  assert.deepEqual(calls, [], "blocked accept must not call the signing client");
  const audit = toolset.auditTrail.records;
  assert.equal(audit.at(-1)?.decision, "rejected");
  assert.equal(toolset.auditTrail.verify().valid, true);
});

test("accept and finalize pay out only after verification passes", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(31337, "Submitted"),
    client: mockClient(calls),
    mode: "write",
  });
  const accepted = JSON.parse(
    await toolNamed(toolset, "sic_accept_task").invoke({ taskId: "1", ...GOOD_EXPECTATIONS }),
  );
  assert.equal(accepted.executed, true);
  assert.equal(accepted.txHash, HASH);
  const finalized = JSON.parse(
    await toolNamed(toolset, "sic_finalize_task").invoke({ taskId: "1", ...GOOD_EXPECTATIONS }),
  );
  assert.equal(finalized.executed, true);
  assert.deepEqual(calls, ["acceptTask", "finalizeTask"]);
  const decisions = toolset.auditTrail.records.map((r) => `${r.action}:${r.decision}`);
  assert.deepEqual(decisions, [
    "verifySubmission:verified",
    "acceptTask:executed",
    "verifySubmission:verified",
    "finalizeTask:executed",
  ]);
});

test("cancel and refund tools call the SDK and are audited", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(),
    client: mockClient(calls),
    mode: "write",
  });
  const cancelled = JSON.parse(await toolNamed(toolset, "sic_cancel_task").invoke({ taskId: "2" }));
  const refunded = JSON.parse(await toolNamed(toolset, "sic_refund_task").invoke({ taskId: "3" }));
  assert.equal(cancelled.txHash, HASH);
  assert.equal(refunded.txHash, HASH);
  assert.deepEqual(calls, ["cancelTask", "refundTask"]);
  assert.equal(toolset.auditTrail.verify().valid, true);
  assert.equal(toolset.auditTrail.records.length, 2);
});

test("dry-run payout still verifies, audits, and sends nothing", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(31337, "Submitted"),
    client: mockClient(calls),
    mode: "dry-run",
  });
  const out = JSON.parse(
    await toolNamed(toolset, "sic_accept_task").invoke({ taskId: "1", ...GOOD_EXPECTATIONS }),
  );
  assert.equal(out.dryRun, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    toolset.auditTrail.records.map((r) => r.decision),
    ["verified", "dry-run"],
  );
});

test("audit trail detects tampering, deletion and reordering", () => {
  const trail = new AuditTrail();
  trail.append({ action: "verifySubmission", decision: "verified", taskId: "1", actorRole: "poster" });
  trail.append({ action: "acceptTask", decision: "executed", taskId: "1", actorRole: "poster" });
  trail.append({ action: "refundTask", decision: "executed", taskId: "2", actorRole: "poster" });
  assert.equal(trail.verify().valid, true);
  const exported = trail.exportJsonl();
  assert.equal(AuditTrail.fromJsonl(exported).headHash, trail.headHash);

  const tampered = trail.records;
  tampered[1].decision = "rejected";
  assert.equal(verifyAuditTrail(tampered).valid, false);
  assert.throws(() => new AuditTrail(tampered), /broken audit trail/);

  const deleted = trail.records.filter((r) => r.seq !== 2);
  assert.equal(verifyAuditTrail(deleted).valid, false);

  const reordered = trail.records;
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  assert.equal(verifyAuditTrail(reordered).valid, false);
});

test("verify and audit tools work read-only and record the decision", async () => {
  const toolset = createSicToolsFromClients({ reader: mockReader(31337, "Submitted") });
  const verification = JSON.parse(
    await toolNamed(toolset, "sic_verify_submission").invoke({
      taskId: "1",
      ...GOOD_EXPECTATIONS,
    }),
  );
  assert.equal(verification.ok, true);
  const audit = JSON.parse(await toolNamed(toolset, "sic_audit_trail").invoke({}));
  assert.equal(audit.valid, true);
  assert.equal(audit.checked, 1);
  assert.equal(audit.records[0].action, "verifySubmission");
});

test("preview resolve returns exact split math read-only", async () => {
  const toolset = createSicToolsFromClients({ reader: mockReader(31337, "Disputed") });
  const out = JSON.parse(await toolNamed(toolset, "sic_preview_resolve").invoke({ taskId: "1", workerShareBps: 6000 }));
  assert.deepEqual(out, { taskId: "1", workerShareBps: 6000, workerGrossUsdc: "15", workerNetUsdc: "14.925", feeUsdc: "0.075", posterRefundUsdc: "10" });
});

test("dispute calls SDK for poster/worker and blocks strangers and wrong status", async () => {
  const calls: string[] = [];
  const poster = createSicToolsFromClients({ reader: mockReader(31337, "Submitted"), client: mockClient(calls, "Submitted", POSTER), mode: "write" });
  const disputed = JSON.parse(await toolNamed(poster, "sic_dispute_task").invoke({ taskId: "1", reason: "result does not match spec" }));
  assert.equal(disputed.executed, true);
  assert.equal(disputed.reasonHash, hashPayload("result does not match spec"));
  assert.deepEqual(calls, ["disputeTask"]);
  assert.equal(poster.auditTrail.records.at(-1)?.evidenceDigest, disputed.reasonHash);

  const strangerCalls: string[] = [];
  const stranger = createSicToolsFromClients({ reader: mockReader(31337, "Submitted"), client: mockClient(strangerCalls, "Submitted", ARBITER), mode: "write" });
  const blocked = JSON.parse(await toolNamed(stranger, "sic_dispute_task").invoke({ taskId: "1", reason: "x" }));
  assert.equal(blocked.blocked, true);
  assert.deepEqual(strangerCalls, []);

  const wrongStatus = createSicToolsFromClients({ reader: mockReader(31337, "Open"), client: mockClient([], "Open", POSTER), mode: "write" });
  const blocked2 = JSON.parse(await toolNamed(wrongStatus, "sic_dispute_task").invoke({ taskId: "1", reason: "x" }));
  assert.equal(blocked2.blocked, true);
  assert.match(blocked2.reason, /expected Submitted/);
});

test("resolve is arbiter-only, previews split, and blocks wrong status", async () => {
  const calls: string[] = [];
  const arbiter = createSicToolsFromClients({ reader: mockReader(31337, "Disputed"), client: mockClient(calls, "Disputed", ARBITER), mode: "write" });
  const resolved = JSON.parse(await toolNamed(arbiter, "sic_resolve_dispute").invoke({ taskId: "1", workerShareBps: 6000 }));
  assert.equal(resolved.executed, true);
  assert.equal(resolved.preview.workerNetUsdc, "14.925");
  assert.equal(resolved.preview.posterRefundUsdc, "10");
  assert.deepEqual(calls, ["resolveDispute"]);
  assert.equal(arbiter.auditTrail.records.at(-1)?.actorRole, "arbiter");

  const posterCalls: string[] = [];
  const poster = createSicToolsFromClients({ reader: mockReader(31337, "Disputed"), client: mockClient(posterCalls, "Disputed", POSTER), mode: "write" });
  const blocked = JSON.parse(await toolNamed(poster, "sic_resolve_dispute").invoke({ taskId: "1", workerShareBps: 6000 }));
  assert.equal(blocked.blocked, true);
  assert.match(blocked.reason, /not the escrow arbiter/);
  assert.deepEqual(posterCalls, []);

  const submitted = createSicToolsFromClients({ reader: mockReader(31337, "Submitted"), client: mockClient([], "Submitted", ARBITER), mode: "write" });
  const blocked2 = JSON.parse(await toolNamed(submitted, "sic_resolve_dispute").invoke({ taskId: "1", workerShareBps: 6000 }));
  assert.equal(blocked2.blocked, true);
  assert.match(blocked2.reason, /expected Disputed/);
});

test("assign worker is poster-only on open tasks; dry-run dispute/resolve send nothing", async () => {
  const calls: string[] = [];
  const poster = createSicToolsFromClients({ reader: mockReader(31337, "Open"), client: mockClient(calls, "Open", POSTER), mode: "write" });
  const assigned = JSON.parse(await toolNamed(poster, "sic_assign_worker").invoke({ taskId: "1", worker: WORKER }));
  assert.equal(assigned.executed, true);
  assert.deepEqual(calls, ["assignWorker"]);

  const dryCalls: string[] = [];
  const dry = createSicToolsFromClients({ reader: mockReader(31337, "Disputed"), client: mockClient(dryCalls, "Disputed", ARBITER), mode: "dry-run" });
  const out = JSON.parse(await toolNamed(dry, "sic_resolve_dispute").invoke({ taskId: "1", workerShareBps: 5000 }));
  assert.equal(out.dryRun, true);
  assert.deepEqual(dryCalls, []);
});

test("file-backed audit trail persists across restart and refuses tampering", () => {
  const dir = mkdtempSync(join(tmpdir(), "sic-audit-"));
  const file = join(dir, "audit.jsonl");
  const first = AuditTrail.openFile(file);
  first.append({ action: "disputeTask", decision: "executed", taskId: "1", actorRole: "poster" });
  first.append({ action: "resolveDispute", decision: "executed", taskId: "1", actorRole: "arbiter" });
  const reopened = AuditTrail.openFile(file);
  assert.equal(reopened.records.length, 2);
  assert.equal(reopened.headHash, first.headHash);
  reopened.append({ action: "refundTask", decision: "dry-run", taskId: "2", actorRole: "poster" });
  assert.equal(AuditTrail.openFile(file).verify().valid, true);
  const lines = readFileSync(file, "utf8").trim().split("\n");
  const tampered = JSON.parse(lines[0]);
  tampered.decision = "rejected";
  writeFileSync(file, [JSON.stringify(tampered), ...lines.slice(1)].join("\n") + "\n");
  assert.throws(() => AuditTrail.openFile(file), /broken audit trail/);
});

test("role profiles register only least-privilege write tools", () => {
  const names = (profile: "read-only" | "poster" | "worker" | "arbiter") =>
    createSicToolsFromClients({
      reader: mockReader(), client: mockClient([]), mode: "write", roleProfile: profile,
    }).tools.map((t) => t.name);
  assert.deepEqual(names("read-only"), [
    "sic_quote", "sic_list_tasks", "sic_read_task", "sic_verify_submission", "sic_preview_resolve", "sic_audit_trail",
  ]);
  assert.deepEqual(names("poster").slice(6), [
    "sic_post_task", "sic_accept_task", "sic_refund_task", "sic_cancel_task",
    "sic_finalize_task", "sic_assign_worker", "sic_dispute_task",
  ]);
  assert.deepEqual(names("worker").slice(6), ["sic_claim_task", "sic_submit_result", "sic_dispute_task"]);
  assert.deepEqual(names("arbiter").slice(6), ["sic_resolve_dispute"]);
  // Cross-role tools are absent, not merely discouraged in a prompt.
  assert.ok(!names("worker").includes("sic_accept_task"));
  assert.ok(!names("poster").includes("sic_claim_task"));
  assert.ok(!names("arbiter").includes("sic_post_task"));
  // Compatibility: no profile keeps all 16 tools.
  assert.equal(createSicToolsFromClients({ reader: mockReader(), client: mockClient([]), mode: "write" }).tools.length, 16);
});

test("maxTaskUsdc blocks post and payout above cap with 0 tx and audit rejection", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(31337, "Submitted"), client: mockClient(calls), mode: "write",
    roleProfile: "poster", maxTaskUsdc: "10",
  });
  const posted = JSON.parse(await toolNamed(toolset, "sic_post_task").invoke({
    amountUsdc: "25", deadlineHours: 24, spec: "too big",
  }));
  assert.equal(posted.blocked, true);
  assert.match(posted.reason, /exceeds maxTaskUsdc 10 USDC/);
  const accepted = JSON.parse(await toolNamed(toolset, "sic_accept_task").invoke({
    taskId: "1", ...GOOD_EXPECTATIONS,
  }));
  assert.equal(accepted.blocked, true);
  assert.match(accepted.reason, /exceeds maxTaskUsdc/);
  assert.deepEqual(calls, [], "cap-blocked writes must not call the signing client");
  assert.deepEqual(toolset.auditTrail.records.map((r) => r.decision), ["rejected", "verified", "rejected"]);
  assert.equal(toolset.maxTaskUsdc, "10");
  assert.throws(
    () => createSicToolsFromClients({ reader: mockReader(), maxTaskUsdc: "1.1234567" }),
    /Invalid USDC amount/,
  );
});

test("confirmWrite approval: true executes, false/error/timeout send 0 tx and audit rejected", async () => {
  const run = async (confirmWrite: never, confirmTimeoutMs = 1000) => {
    const calls: string[] = [];
    const toolset = createSicToolsFromClients({
      reader: mockReader(), client: mockClient(calls), mode: "write",
      roleProfile: "poster", confirmWrite, confirmTimeoutMs,
    });
    const out = JSON.parse(await toolNamed(toolset, "sic_post_task").invoke({
      amountUsdc: "25", deadlineHours: 24, spec: "needs approval",
    }));
    return { calls, out, toolset };
  };
  const seen: string[] = [];
  const ok = await run((async (req: { action: string; amountUsdc: string | null }) => {
    seen.push(`${req.action}:${req.amountUsdc}`);
    return true;
  }) as never);
  assert.equal(ok.out.dryRun, false);
  assert.deepEqual(ok.calls, ["postTask"]);
  assert.deepEqual(seen, ["postTask:25"]);

  for (const hook of [
    async () => false,
    async () => { throw new Error("operator said no"); },
    async () => "yes",
  ]) {
    const blockedRun = await run(hook as never);
    assert.equal(blockedRun.out.blocked, true);
    assert.equal(blockedRun.out.executed, false);
    assert.deepEqual(blockedRun.calls, []);
    assert.equal(blockedRun.toolset.auditTrail.records.at(-1)?.decision, "rejected");
  }
  const timedOut = await run((() => new Promise<boolean>(() => {})) as never, 10);
  assert.equal(timedOut.out.blocked, true);
  assert.match(timedOut.out.reason, /timed out/);
  assert.deepEqual(timedOut.calls, []);
});

test("negative cases: duplicate claim, early accept, wrong worker submit, second payout", async () => {
  // Duplicate claim: task already Assigned.
  const claimCalls: string[] = [];
  const worker = createSicToolsFromClients({
    reader: mockReader(31337, "Assigned"), client: mockClient(claimCalls, "Assigned", WORKER),
    mode: "write", roleProfile: "worker",
  });
  const dup = JSON.parse(await toolNamed(worker, "sic_claim_task").invoke({ taskId: "1" }));
  assert.equal(dup.blocked, true);
  assert.match(dup.reason, /expected Open/);
  assert.deepEqual(claimCalls, []);

  // Wrong worker submits.
  const submitCalls: string[] = [];
  const stranger = createSicToolsFromClients({
    reader: mockReader(31337, "Assigned"), client: mockClient(submitCalls, "Assigned", POSTER),
    mode: "write", roleProfile: "worker",
  });
  const wrongWorker = JSON.parse(await toolNamed(stranger, "sic_submit_result").invoke({ taskId: "1", result: RESULT }));
  assert.equal(wrongWorker.blocked, true);
  assert.match(wrongWorker.reason, /not the assigned worker/);
  assert.deepEqual(submitCalls, []);

  // Early accept (still Assigned) and second payout (already Accepted).
  for (const status of ["Assigned", "Accepted"]) {
    const calls: string[] = [];
    const poster = createSicToolsFromClients({
      reader: mockReader(31337, status), client: mockClient(calls, status, POSTER),
      mode: "write", roleProfile: "poster",
    });
    const out = JSON.parse(await toolNamed(poster, "sic_accept_task").invoke({ taskId: "1", ...GOOD_EXPECTATIONS }));
    assert.equal(out.blocked, true, status);
    assert.equal(out.executed, false, status);
    assert.deepEqual(calls, [], status);
  }
});
