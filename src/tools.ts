import { tool } from "@langchain/core/tools";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  asAddress,
  createSicClient,
  createSicReader,
  hashPayload,
  type SicClient,
  type SicReader,
  type TaskView,
} from "sic-escrow-mcp";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { AuditTrail } from "./audit.js";
import { SpendBudget } from "./budget.js";
import {
  verifySubmission,
  type SubmissionExpectations,
  type VerificationPolicy,
  type VerificationResult,
} from "./verification.js";

/**
 * Safety model, mirroring the SIC acceptance criteria:
 * - mode "read-only" (default): write tools are not registered at all.
 * - mode "dry-run": write tools are registered but never send a
 *   transaction; they return what would be called.
 * - mode "write": write tools send transactions. Explicit opt-in only.
 * Base mainnet (chain 8453) is refused unless allowMainnet is true,
 * which defaults to the SIC_MAINNET=true environment opt-in. The
 * underlying SDK enforces the same gate; this layer re-checks so an
 * env opt-in cannot silently override a code-level refusal.
 */
export type SicToolsMode = "read-only" | "dry-run" | "write";

/**
 * Least-privilege registration profile. Read tools are always
 * registered; write tools are filtered by role before the toolset is
 * handed to an agent. Omitting the profile keeps the 0.2.0 behavior
 * (all write tools in dry-run/write mode) for compatibility.
 */
export type SicRoleProfile = "read-only" | "poster" | "worker" | "arbiter";

export type SicWriteConfirmationRequest = {
  action: string;
  actorRole: string;
  taskId: string | null;
  /** Task amount in USDC when known before sending, else null. */
  amountUsdc: string | null;
  params: Record<string, unknown>;
  /**
   * SHA-256 over the canonical approval descriptor (chain, escrow,
   * action, role, task, amount, params digest). An operator UI should
   * display this digest and return it with the approval; a returned
   * digest that does not match blocks the write, so an approval given
   * for one action can never be replayed onto a mutated one.
   */
  approvalDigest: string;
  /** One-time nonce inside the digest: identical writes get distinct approvals. */
  approvalNonce: string;
  /** Approval is only valid until this ISO timestamp. */
  expiresAt: string;
};

/** Boolean (legacy) or digest-bound approval. */
export type SicWriteConfirmationVerdict =
  | boolean
  | { approved: boolean; approvalDigest?: string };

/**
 * Operator approval hook for real writes. Return true to allow the
 * transaction. False, a thrown/rejected error, a non-boolean result,
 * or a timeout all fail closed: nothing is sent and the rejection is
 * written to the audit trail. Dry-run sends nothing, so it does not
 * ask for approval.
 */
export type SicWriteConfirmationHook = (
  request: SicWriteConfirmationRequest,
) => SicWriteConfirmationVerdict | Promise<SicWriteConfirmationVerdict>;

/** Canonical digest binding an operator approval to one exact write. */
export function approvalDigestFor(descriptor: {
  chainId: number; escrow: string; action: string; actorRole: string;
  taskId: string | null; amountUsdc: string | null; params: Record<string, unknown>;
  approvalNonce?: string;
}): string {
  const canonical = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  };
  return `0x${createHash("sha256").update(canonical(descriptor)).digest("hex")}`;
}

const PROFILE_WRITE_TOOLS: Record<SicRoleProfile, ReadonlySet<string>> = {
  "read-only": new Set(),
  poster: new Set([
    "sic_post_task",
    "sic_accept_task",
    "sic_refund_task",
    "sic_cancel_task",
    "sic_finalize_task",
    "sic_assign_worker",
    "sic_dispute_task",
  ]),
  worker: new Set(["sic_claim_task", "sic_submit_result", "sic_dispute_task"]),
  arbiter: new Set(["sic_resolve_dispute"]),
};

export type SicToolsOptions = {
  rpcUrl: string;
  escrow: string;
  usdc: string;
  /** Required for mode "write". Never logged by this package. */
  privateKey?: string;
  mode?: SicToolsMode;
  allowMainnet?: boolean;
  /** Shared audit trail; a fresh in-memory one is created if omitted. */
  auditTrail?: AuditTrail;
  /** JSONL file for a persistent audit trail (ignored if auditTrail is given). */
  auditTrailPath?: string;
  /** Payout verification policy. Evidence anchor required by default. */
  verificationPolicy?: VerificationPolicy;
  /** Least-privilege write-tool registration profile. */
  roleProfile?: SicRoleProfile;
  /**
   * Per-task spend cap in USDC as a decimal string, e.g. "25".
   * Post/fund and payout/resolve actions above the cap are blocked
   * fail-closed and send nothing. Parsed exactly to micro-USDC.
   */
  maxTaskUsdc?: string;
  /**
   * Cumulative spend cap in USDC across this toolset (and across
   * restarts with budgetLedgerPath). Post/fund and payout/resolve
   * reserve against it before sending; uncertain sends keep counting
   * and block re-sends of the same action+task until reconciled.
   */
  maxTotalUsdc?: string;
  /** JSONL file for a persistent budget ledger (hash-chained). */
  budgetLedgerPath?: string;
  /** Shared budget ledger; created from maxTotalUsdc if omitted. */
  spendBudget?: SpendBudget;
  /** Operator approval hook for real writes; fail-closed. */
  confirmWrite?: SicWriteConfirmationHook;
  /** Approval timeout in milliseconds. Default 30000. */
  confirmTimeoutMs?: number;
};

export const BASE_MAINNET_CHAIN_ID = 8453;

export function mainnetOptedIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SIC_MAINNET?.trim().toLowerCase() === "true";
}

export function assertChainAllowed(chainId: number, allowMainnet: boolean): void {
  if (chainId === BASE_MAINNET_CHAIN_ID && !allowMainnet) {
    throw new Error(
      "Refusing Base mainnet (chain 8453). Use local Anvil (31337) or Base Sepolia (84532), " +
        "or set SIC_MAINNET=true only for a deployment you intend to run on mainnet.",
    );
  }
}

/** Parse a decimal USDC string into micro-USDC (6 decimals), exactly. */
export function parseUsdc(amountUsdc: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amountUsdc.trim());
  if (!match) {
    throw new Error(
      `Invalid USDC amount "${amountUsdc}". Use a decimal string with at most 6 decimal places, e.g. "25" or "24.875".`,
    );
  }
  const whole = BigInt(match[1]);
  const frac = BigInt((match[2] ?? "").padEnd(6, "0"));
  const micro = whole * 1_000_000n + frac;
  if (micro <= 0n) throw new Error("USDC amount must be greater than zero.");
  return micro;
}

export function formatMicroUsdc(micro: bigint): string {
  const sign = micro < 0n ? "-" : "";
  const abs = micro < 0n ? -micro : micro;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
}

function taskToJson(task: TaskView): Record<string, unknown> {
  return {
    taskId: task.id.toString(),
    poster: task.poster,
    worker: task.worker,
    amountUsdc: formatMicroUsdc(task.amount),
    amountMicro: task.amount.toString(),
    deadline: task.deadline.toString(),
    postedAt: task.postedAt.toString(),
    submittedAt: task.submittedAt.toString(),
    status: task.statusName,
    feeBpsSnapshot: task.feeBpsSnapshot,
    specHash: task.specHash,
    resultHash: task.resultHash,
    disputeReasonHash: task.disputeReasonHash,
  };
}

const amountField = z
  .string()
  .describe('Task amount in USDC as a decimal string, e.g. "25" or "24.875".');
const taskIdField = z.string().describe('Numeric SIC task id as a string, e.g. "1".');

const expectationFields = {
  expectedPoster: z.string().optional().describe("Expected poster address; payout blocked on mismatch."),
  expectedWorker: z.string().optional().describe("Expected worker address; payout blocked on mismatch."),
  expectedAmountUsdc: z
    .string()
    .optional()
    .describe('Expected task amount in USDC, e.g. "25"; payout blocked on mismatch.'),
  expectedDeadline: z
    .string()
    .optional()
    .describe("Expected deadline as unix seconds; payout blocked on mismatch."),
  expectedSpec: z
    .string()
    .optional()
    .describe("Expected spec text; re-hashed and compared to the on-chain specHash."),
  expectedResult: z
    .string()
    .optional()
    .describe(
      "Expected result text; re-hashed and compared to the on-chain resultHash. Required unless expectedResultHash is given.",
    ),
  expectedResultHash: z
    .string()
    .optional()
    .describe("Expected on-chain resultHash (0x + 64 hex), alternative to expectedResult."),
  evidenceUri: z.string().optional().describe("Off-chain evidence location, recorded in the audit trail."),
  evidenceDigest: z
    .string()
    .optional()
    .describe("Off-chain evidence digest (0x + 64 hex), recorded in the audit trail."),
  evidenceManifestJson: z
    .string()
    .optional()
    .describe("Canonical sic-evidence-manifest/v1 JSON submitted as result text; bound to chain/escrow/task/spec and checked before payout."),
  evidenceFiles: z
    .array(z.object({ path: z.string(), content: z.string() }))
    .optional()
    .describe("Delivered evidence file contents; every SHA-256 and size must match the manifest, no missing or extra files."),
};

type ExpectationInput = {
  expectedPoster?: string;
  expectedWorker?: string;
  expectedAmountUsdc?: string;
  expectedDeadline?: string;
  expectedSpec?: string;
  expectedResult?: string;
  expectedResultHash?: string;
  evidenceUri?: string;
  evidenceDigest?: string;
  evidenceManifestJson?: string;
  evidenceFiles?: { path: string; content: string }[];
};

function toExpectations(input: ExpectationInput): SubmissionExpectations {
  return {
    expectedPoster: input.expectedPoster,
    expectedWorker: input.expectedWorker,
    expectedAmountMicro:
      input.expectedAmountUsdc === undefined ? undefined : parseUsdc(input.expectedAmountUsdc),
    expectedDeadline:
      input.expectedDeadline === undefined ? undefined : BigInt(input.expectedDeadline),
    expectedSpec: input.expectedSpec,
    expectedResult: input.expectedResult,
    expectedResultHash: input.expectedResultHash,
    evidenceUri: input.evidenceUri,
    evidenceDigest: input.evidenceDigest,
    evidenceManifestJson: input.evidenceManifestJson,
    evidenceFiles: input.evidenceFiles,
  };
}

export type SicToolset = {
  tools: StructuredToolInterface[];
  reader: SicReader;
  client: SicClient | null;
  mode: SicToolsMode;
  auditTrail: AuditTrail;
  roleProfile: SicRoleProfile | null;
  maxTaskUsdc: string | null;
  maxTotalUsdc: string | null;
  spendBudget: SpendBudget | null;
};

/**
 * Build the toolset from already-created SDK clients. Split from
 * createSicTools so tests can inject a mocked SDK surface.
 */
export function createSicToolsFromClients(args: {
  reader: SicReader;
  client?: SicClient | null;
  mode?: SicToolsMode;
  allowMainnet?: boolean;
  auditTrail?: AuditTrail;
  auditTrailPath?: string;
  verificationPolicy?: VerificationPolicy;
  roleProfile?: SicRoleProfile;
  maxTaskUsdc?: string;
  maxTotalUsdc?: string;
  budgetLedgerPath?: string;
  spendBudget?: SpendBudget;
  confirmWrite?: SicWriteConfirmationHook;
  confirmTimeoutMs?: number;
}): SicToolset {
  const mode = args.mode ?? "read-only";
  const allowMainnet = args.allowMainnet ?? mainnetOptedIn();
  assertChainAllowed(args.reader.chainId, allowMainnet);
  if (mode === "write" && !args.client) {
    throw new Error('mode "write" requires a signing client (privateKey).');
  }
  const reader = args.reader;
  const client = args.client ?? null;
  const auditTrail = args.auditTrail ?? (args.auditTrailPath ? AuditTrail.openFile(args.auditTrailPath) : new AuditTrail());
  const verificationPolicy = args.verificationPolicy ?? {};
  const roleProfile = args.roleProfile ?? null;
  if (roleProfile !== null && !(roleProfile in PROFILE_WRITE_TOOLS)) {
    throw new Error(`Unknown roleProfile "${String(roleProfile)}".`);
  }
  const maxTaskMicro = args.maxTaskUsdc === undefined ? null : parseUsdc(args.maxTaskUsdc);
  const spendBudget = args.spendBudget ??
    (args.maxTotalUsdc === undefined ? null
      : new SpendBudget(parseUsdc(args.maxTotalUsdc), { filePath: args.budgetLedgerPath }));
  const confirmTimeoutMs = args.confirmTimeoutMs ?? 30_000;
  if (!Number.isFinite(confirmTimeoutMs) || confirmTimeoutMs <= 0) {
    throw new Error("confirmTimeoutMs must be a positive finite number.");
  }

  async function verifyTask(
    taskId: string,
    input: ExpectationInput,
    actorRole: string,
  ): Promise<VerificationResult> {
    const task = await reader.readTask(BigInt(taskId));
    const result = verifySubmission(task, toExpectations(input), verificationPolicy, { chainId: reader.chainId, escrow: reader.escrow });
    auditTrail.append({
      action: "verifySubmission",
      decision: result.ok ? "verified" : "rejected",
      taskId,
      actorRole,
      evidenceDigest: result.evidenceDigest,
      details: {
        status: result.status,
        failures: result.failures,
        evidenceUri: input.evidenceUri ?? null,
      },
    });
    return result;
  }

  const readTools: StructuredToolInterface[] = [
    tool(
      async ({ amountUsdc }: { amountUsdc: string }) => {
        const amount = parseUsdc(amountUsdc);
        const quote = await reader.quoteFee(amount);
        return JSON.stringify({
          amountUsdc: formatMicroUsdc(amount),
          feeUsdc: formatMicroUsdc(quote.fee),
          workerNetUsdc: formatMicroUsdc(quote.workerNet),
        });
      },
      {
        name: "sic_quote",
        description:
          "Quote the SIC protocol fee for a task amount in USDC. Returns the fee and the net amount the worker receives on acceptance. Read-only, no transaction.",
        schema: z.object({ amountUsdc: amountField }),
      },
    ),
    tool(
      async ({ status }: { status?: string }) => {
        const tasks = await reader.listTasks();
        const filtered = status
          ? tasks.filter((t) => t.statusName.toLowerCase() === status.toLowerCase())
          : tasks;
        return JSON.stringify({ count: filtered.length, tasks: filtered.map(taskToJson) });
      },
      {
        name: "sic_list_tasks",
        description:
          "List SIC escrow tasks, optionally filtered by status (Open, Assigned, Submitted, Disputed, Accepted, Refunded, Resolved, Cancelled). Read-only, no transaction.",
        schema: z.object({
          status: z.string().optional().describe("Optional status filter, e.g. Open."),
        }),
      },
    ),
    tool(
      async ({ taskId }: { taskId: string }) => {
        const task = await reader.readTask(BigInt(taskId));
        return JSON.stringify(taskToJson(task));
      },
      {
        name: "sic_read_task",
        description:
          "Read one SIC escrow task by id: poster, worker, amount, deadline, status and hashes. Read-only, no transaction.",
        schema: z.object({ taskId: taskIdField }),
      },
    ),
    tool(
      async (input: { taskId: string } & ExpectationInput) => {
        const result = await verifyTask(input.taskId, input, "verifier");
        return JSON.stringify({ ...result, auditHeadHash: auditTrail.headHash });
      },
      {
        name: "sic_verify_submission",
        description:
          "Verify a submitted SIC task before payout: status, poster, worker, amount, deadline, spec/result hashes and evidence anchor. Fail-closed; sends no transaction. The decision is written to the audit trail.",
        schema: z.object({ taskId: taskIdField, ...expectationFields }),
      },
    ),
    tool(
      async ({ taskId, workerShareBps }: { taskId: string; workerShareBps: number }) => {
        const split = await reader.previewResolve(BigInt(taskId), workerShareBps);
        return JSON.stringify({
          taskId,
          workerShareBps,
          workerGrossUsdc: formatMicroUsdc(split.workerGross),
          workerNetUsdc: formatMicroUsdc(split.workerNet),
          feeUsdc: formatMicroUsdc(split.fee),
          posterRefundUsdc: formatMicroUsdc(split.posterRefund),
        });
      },
      {
        name: "sic_preview_resolve",
        description:
          "Preview a dispute resolution split before resolving: worker gross/net, protocol fee and poster refund for a worker share in basis points (0-10000). Read-only, sends nothing. Always preview before sic_resolve_dispute.",
        schema: z.object({
          taskId: taskIdField,
          workerShareBps: z.number().int().min(0).max(10000).describe("Worker gross share in basis points, 0-10000."),
        }),
      },
    ),
    tool(
      async () =>
        JSON.stringify({
          ...auditTrail.verify(),
          budget: spendBudget ? spendBudget.snapshot() : null,
          records: auditTrail.records,
          jsonl: auditTrail.exportJsonl(),
        }),
      {
        name: "sic_audit_trail",
        description:
          "Export and verify the append-only hash-chained audit trail of verification decisions and write actions. Detects edited, deleted or reordered records. Read-only.",
        schema: z.object({}),
      },
    ),
  ];

  if (mode === "read-only" || roleProfile === "read-only") {
    return {
      tools: readTools,
      reader,
      client,
      mode,
      auditTrail,
      roleProfile,
      maxTaskUsdc: maxTaskMicro === null ? null : formatMicroUsdc(maxTaskMicro),
      maxTotalUsdc: spendBudget === null ? null : formatMicroUsdc(spendBudget.maxTotalMicro),
      spendBudget,
    };
  }

  // In dry-run mode every write tool reports the call it would make and
  // sends nothing. In write mode it calls the SDK client for real.
  /** Actions that authorize money out of escrow or the signer wallet. */
  const MONEY_ACTIONS = new Set(["postTask", "acceptTask", "finalizeTask", "resolveDispute"]);
  /** Expected on-chain task status after each write settles. */
  const EXPECTED_STATUS: Record<string, string> = {
    postTask: "Open", claimTask: "Assigned", assignWorker: "Assigned",
    submitResult: "Submitted", acceptTask: "Accepted", finalizeTask: "Accepted",
    disputeTask: "Disputed", resolveDispute: "Resolved",
    refundTask: "Refunded", cancelTask: "Cancelled",
  };

  async function runWrite(
    action: string,
    params: Record<string, unknown>,
    send: () => Promise<Record<string, unknown>>,
    audit: {
      taskId?: string | null;
      actorRole: string;
      evidenceDigest?: string | null;
      details?: Record<string, unknown>;
      /** Exact task amount when known; checked against maxTaskUsdc. */
      amountMicro?: bigint | null;
    },
  ): Promise<string> {
    const reject = (reason: string, extra: Record<string, unknown> = {}) => {
      const record = auditTrail.append({
        action, decision: "rejected",
        taskId: audit.taskId ?? null, actorRole: audit.actorRole,
        evidenceDigest: audit.evidenceDigest ?? null,
        details: { ...(audit.details ?? {}), reason, ...extra },
      });
      return JSON.stringify({
        dryRun: mode === "dry-run", action, taskId: audit.taskId ?? null,
        executed: false, blocked: true, reason, auditHash: record.hash,
      });
    };
    if (maxTaskMicro !== null && audit.amountMicro != null && audit.amountMicro > maxTaskMicro) {
      return reject(
        `task amount ${formatMicroUsdc(audit.amountMicro)} USDC exceeds maxTaskUsdc ` +
        `${formatMicroUsdc(maxTaskMicro)} USDC`,
        { amountUsdc: formatMicroUsdc(audit.amountMicro), maxTaskUsdc: formatMicroUsdc(maxTaskMicro) },
      );
    }
    if (mode === "dry-run") {
      const record = auditTrail.append({
        action, decision: "dry-run",
        taskId: audit.taskId ?? null, actorRole: audit.actorRole,
        evidenceDigest: audit.evidenceDigest ?? null,
        details: audit.details ?? {},
      });
      return JSON.stringify({ dryRun: true, action, params, auditHash: record.hash });
    }
    // Cumulative budget: reserve before approval/dispatch so concurrent
    // writes cannot both pass against the same headroom. A committed or
    // uncertain reservation for the same action+task blocks re-sends
    // (double-pay guard) until an operator reconciles it.
    let reservationId: string | null = null;
    if (spendBudget && MONEY_ACTIONS.has(action) && audit.amountMicro != null) {
      if (spendBudget.hasBlockingReservation(action, audit.taskId ?? null)) {
        return reject(
          `${action} for task ${audit.taskId} already has a committed/uncertain budget ` +
          `reservation; reconcile it against the chain before re-sending`,
          { budget: spendBudget.snapshot() },
        );
      }
      reservationId = spendBudget.reserve(action, audit.taskId ?? null, audit.amountMicro);
      if (reservationId === null) {
        return reject(
          `cumulative spend cap maxTotalUsdc ${formatMicroUsdc(spendBudget.maxTotalMicro)} USDC ` +
          `would be exceeded by ${formatMicroUsdc(audit.amountMicro)} USDC`,
          { budget: spendBudget.snapshot() },
        );
      }
    }
    if (args.confirmWrite) {
      const approvalNonce = randomUUID();
      const approvalDigest = approvalDigestFor({
        chainId: reader.chainId, escrow: reader.escrow, action,
        actorRole: audit.actorRole, taskId: audit.taskId ?? null,
        amountUsdc: audit.amountMicro == null ? null : formatMicroUsdc(audit.amountMicro),
        params, approvalNonce,
      });
      let approved = false;
      let rejection = "operator approval was not granted";
      try {
        const verdict = await Promise.race([
          Promise.resolve(args.confirmWrite({
            action, actorRole: audit.actorRole,
            taskId: audit.taskId ?? null,
            amountUsdc: audit.amountMicro == null ? null : formatMicroUsdc(audit.amountMicro),
            params, approvalDigest, approvalNonce,
            expiresAt: new Date(Date.now() + confirmTimeoutMs).toISOString(),
          })),
          new Promise<never>((_resolve, rejectPromise) => {
            const timer = setTimeout(
              () => rejectPromise(new Error(`operator approval timed out after ${confirmTimeoutMs}ms`)),
              confirmTimeoutMs,
            );
            timer.unref?.();
          }),
        ]);
        if (verdict === true) approved = true;
        else if (verdict && typeof verdict === "object" && verdict.approved === true) {
          if (verdict.approvalDigest !== undefined && verdict.approvalDigest !== approvalDigest) {
            rejection = "operator approval digest does not match this exact write (mutated or replayed approval)";
          } else approved = true;
        } else rejection = "operator approval returned a non-true result";
      } catch (error) {
        rejection = error instanceof Error ? error.message : String(error);
      }
      if (!approved) {
        if (reservationId) spendBudget!.release(reservationId);
        return reject(rejection, { approvalDigest });
      }
    }
    try {
      const result = await send();
      const settledTaskId =
        audit.taskId ?? (typeof result.taskId === "string" ? result.taskId : null);
      // Post-settlement verification: re-read the task and check the
      // status the write was supposed to produce. A mismatch means the
      // outcome is uncertain (never silently "success"): the budget
      // reservation stays uncertain and blocks re-sends.
      let settlement: Record<string, unknown> | null = null;
      const expectedStatus = EXPECTED_STATUS[action];
      if (settledTaskId !== null && expectedStatus) {
        try {
          const after = await reader.readTask(BigInt(settledTaskId));
          settlement = {
            verified: after.statusName === expectedStatus,
            expectedStatus, actualStatus: after.statusName,
          };
        } catch (error) {
          settlement = {
            verified: false, expectedStatus, actualStatus: null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      if (reservationId) {
        if (settlement === null || settlement.verified === true) spendBudget!.commit(reservationId);
        else spendBudget!.markUncertain(reservationId);
      }
      const record = auditTrail.append({
        action, decision: "executed",
        taskId: settledTaskId,
        actorRole: audit.actorRole,
        evidenceDigest: audit.evidenceDigest ?? null,
        details: {
          ...(audit.details ?? {}), txHash: result.txHash ?? null,
          settlement, budgetReservation: reservationId,
        },
      });
      return JSON.stringify({
        dryRun: false, action, ...result, settlement,
        budget: spendBudget ? spendBudget.snapshot() : null,
        auditHash: record.hash,
      });
    } catch (error) {
      // The transaction may still have landed: keep the amount counted
      // as uncertain instead of freeing budget for a blind retry.
      if (reservationId) spendBudget!.markUncertain(reservationId);
      auditTrail.append({
        action, decision: "failed",
        taskId: audit.taskId ?? null,
        actorRole: audit.actorRole,
        evidenceDigest: audit.evidenceDigest ?? null,
        details: {
          ...(audit.details ?? {}),
          error: error instanceof Error ? error.message : String(error),
          budgetReservation: reservationId,
          budgetState: reservationId ? "uncertain" : null,
        },
      });
      throw error;
    }
  }

  /** Payout actions (accept/finalize) verify first and fail closed. */
  async function runPayout(
    action: "acceptTask" | "finalizeTask",
    input: { taskId: string } & ExpectationInput,
    actorRole: string,
    send: () => Promise<Record<string, unknown>>,
  ): Promise<string> {
    const verification = await verifyTask(input.taskId, input, actorRole);
    if (!verification.ok) {
      return JSON.stringify({
        dryRun: mode === "dry-run",
        action,
        taskId: input.taskId,
        executed: false,
        blocked: true,
        verification,
        auditHeadHash: auditTrail.headHash,
      });
    }
    const task = await reader.readTask(BigInt(input.taskId));
    return runWrite(action, { taskId: input.taskId }, send, {
      taskId: input.taskId,
      actorRole,
      evidenceDigest: verification.evidenceDigest,
      amountMicro: task.amount,
      details: { verification: "passed", evidenceUri: input.evidenceUri ?? null },
    });
  }


  function blocked(action: string, taskId: string, reason: string, actorRole: string, evidenceDigest: string | null = null): string {
    auditTrail.append({ action, decision: "rejected", taskId, actorRole, evidenceDigest, details: { reason } });
    return JSON.stringify({ dryRun: mode === "dry-run", action, taskId, executed: false, blocked: true, reason, auditHeadHash: auditTrail.headHash });
  }

  const sameAddress = (a?: string | null, b?: string | null) =>
    !!a && !!b && a.toLowerCase() === b.toLowerCase();

  const writeTools: StructuredToolInterface[] = [
    tool(
      async (input: { amountUsdc: string; deadlineHours: number; spec: string }) => {
        const amount = parseUsdc(input.amountUsdc);
        const deadline = BigInt(Math.floor(Date.now() / 1000) + input.deadlineHours * 3600);
        return runWrite(
          "postTask",
          { amountUsdc: input.amountUsdc, deadline: deadline.toString(), spec: input.spec },
          async () => {
            const posted = await client!.postTask(amount, deadline, input.spec);
            return { taskId: posted.taskId.toString(), txHash: posted.hash };
          },
          {
            actorRole: "poster",
            amountMicro: amount,
            details: { amountUsdc: input.amountUsdc, deadline: deadline.toString() },
          },
        );
      },
      {
        name: "sic_post_task",
        description:
          "Post and fund a new SIC escrow task with USDC. The amount is locked in escrow until acceptance, refund or resolution. Sends a transaction in write mode.",
        schema: z.object({
          amountUsdc: amountField,
          deadlineHours: z.number().positive().describe("Hours from now until the task deadline."),
          spec: z.string().min(1).describe("Task specification text the worker must deliver against."),
        }),
      },
    ),
    tool(
      async ({ taskId }: { taskId: string }) => {
        const task = await reader.readTask(BigInt(taskId));
        if (task.statusName !== "Open")
          return blocked("claimTask", taskId, `task status is ${task.statusName}, expected Open`, "worker");
        return runWrite(
          "claimTask",
          { taskId },
          async () => {
            const tx = await client!.claimTask(BigInt(taskId));
            return { taskId, txHash: tx.hash, executed: true };
          },
          { taskId, actorRole: "worker", amountMicro: task.amount },
        );
      },
      {
        name: "sic_claim_task",
        description:
          "Claim an open SIC task as the worker. Blocked fail-closed if the task is not Open (including duplicate claims). Sends a transaction in write mode.",
        schema: z.object({ taskId: taskIdField }),
      },
    ),
    tool(
      async ({ taskId, result }: { taskId: string; result: string }) => {
        const task = await reader.readTask(BigInt(taskId));
        if (task.statusName !== "Assigned")
          return blocked("submitResult", taskId, `task status is ${task.statusName}, expected Assigned`, "worker");
        if (mode === "write" && !sameAddress(client!.account, task.worker))
          return blocked("submitResult", taskId, "signer is not the assigned worker", "worker");
        return runWrite(
          "submitResult",
          { taskId, result },
          async () => {
            const tx = await client!.submitResult(BigInt(taskId), result);
            return { taskId, txHash: tx.hash, executed: true };
          },
          { taskId, actorRole: "worker", amountMicro: task.amount },
        );
      },
      {
        name: "sic_submit_result",
        description:
          "Submit the result text for a claimed SIC task. Assigned worker only; blocked fail-closed on wrong status or signer. Starts the poster review window. Sends a transaction in write mode.",
        schema: z.object({
          taskId: taskIdField,
          result: z.string().min(1).describe("The delivered result text."),
        }),
      },
    ),
    tool(
      async (input: { taskId: string } & ExpectationInput) =>
        runPayout("acceptTask", input, "poster", async () => {
          const tx = await client!.acceptTask(BigInt(input.taskId));
          return { taskId: input.taskId, txHash: tx.hash, executed: true };
        }),
      {
        name: "sic_accept_task",
        description:
          "Accept a submitted SIC task as the poster, but only after fail-closed verification of status, parties, amount, deadline and the expected result/spec hashes. Mismatch or a missing evidence anchor blocks the payout and sends nothing. Pays the worker minus the protocol fee when verification passes.",
        schema: z.object({ taskId: taskIdField, ...expectationFields }),
      },
    ),
    tool(
      async ({ taskId }: { taskId: string }) =>
        runWrite(
          "refundTask",
          { taskId },
          async () => {
            const tx = await client!.refundTask(BigInt(taskId));
            return { taskId, txHash: tx.hash };
          },
          { taskId, actorRole: "poster" },
        ),
      {
        name: "sic_refund_task",
        description:
          "Refund a SIC task back to the poster where the escrow rules allow it. Sends a transaction in write mode.",
        schema: z.object({ taskId: taskIdField }),
      },
    ),
    tool(
      async ({ taskId }: { taskId: string }) =>
        runWrite(
          "cancelTask",
          { taskId },
          async () => {
            const tx = await client!.cancelTask(BigInt(taskId));
            return { taskId, txHash: tx.hash };
          },
          { taskId, actorRole: "poster" },
        ),
      {
        name: "sic_cancel_task",
        description:
          "Cancel an unclaimed open SIC task as the poster and recover the full escrowed amount, where the escrow rules allow it. Sends a transaction in write mode.",
        schema: z.object({ taskId: taskIdField }),
      },
    ),
    tool(
      async (input: { taskId: string } & ExpectationInput) =>
        runPayout("finalizeTask", input, "keeper", async () => {
          const tx = await client!.finalizeTask(BigInt(input.taskId));
          return { taskId: input.taskId, txHash: tx.hash, executed: true };
        }),
      {
        name: "sic_finalize_task",
        description:
          "Finalize a submitted SIC task after the review window, paying the worker like accept. Permissionless on-chain, but this tool still requires the same fail-closed verification as accept before sending.",
        schema: z.object({ taskId: taskIdField, ...expectationFields }),
      },
    ),

    tool(
      async ({ taskId, worker }: { taskId: string; worker: string }) => {
        const task = await reader.readTask(BigInt(taskId));
        if (task.statusName !== "Open") return blocked("assignWorker", taskId, `task status is ${task.statusName}, expected Open`, "poster");
        if (mode === "write" && !sameAddress(client!.account, task.poster))
          return blocked("assignWorker", taskId, "signer is not the task poster", "poster");
        const assignee = asAddress(worker, "worker");
        return runWrite("assignWorker", { taskId, worker: assignee }, async () => {
          const tx = await client!.assignWorker(BigInt(taskId), assignee);
          return { taskId, worker: assignee, txHash: tx.hash, executed: true };
        }, { taskId, actorRole: "poster", amountMicro: task.amount, details: { worker: assignee } });
      },
      {
        name: "sic_assign_worker",
        description: "Assign a specific worker to an open SIC task. Poster only; blocked fail-closed if the task is not Open or the signer is not the poster. Sends a transaction in write mode.",
        schema: z.object({ taskId: taskIdField, worker: z.string().describe("Worker address to assign.") }),
      },
    ),
    tool(
      async ({ taskId, reason, evidenceUri }: { taskId: string; reason: string; evidenceUri?: string }) => {
        const task = await reader.readTask(BigInt(taskId));
        const reasonHash = /^0x[0-9a-fA-F]{64}$/.test(reason.trim()) ? reason.trim() : hashPayload(reason);
        if (task.statusName !== "Submitted")
          return blocked("disputeTask", taskId, `task status is ${task.statusName}, expected Submitted`, "poster-or-worker", reasonHash);
        if (mode === "write" && !sameAddress(client!.account, task.poster) && !sameAddress(client!.account, task.worker))
          return blocked("disputeTask", taskId, "signer is neither poster nor worker", "poster-or-worker", reasonHash);
        const actorRole = mode === "write" && sameAddress(client!.account, task.worker) ? "worker" : "poster";
        return runWrite("disputeTask", { taskId, reasonHash }, async () => {
          const tx = await client!.disputeTask(BigInt(taskId), reason);
          return { taskId, reasonHash, txHash: tx.hash, executed: true };
        }, { taskId, actorRole, evidenceDigest: reasonHash, amountMicro: task.amount, details: { evidenceUri: evidenceUri ?? null } });
      },
      {
        name: "sic_dispute_task",
        description: "Open a dispute on a submitted SIC task during the review window. Poster or worker only; reason is UTF-8 text or a 0x bytes32 hash and only its hash is audited. Blocked fail-closed on wrong status or signer. Sends a transaction in write mode.",
        schema: z.object({
          taskId: taskIdField,
          reason: z.string().min(1).describe("Dispute reason text, or a 0x + 64 hex hash."),
          evidenceUri: z.string().optional().describe("Off-chain evidence location, recorded in the audit trail."),
        }),
      },
    ),
    tool(
      async ({ taskId, workerShareBps, evidenceUri }: { taskId: string; workerShareBps: number; evidenceUri?: string }) => {
        const [task, config, split] = await Promise.all([
          reader.readTask(BigInt(taskId)),
          reader.readConfig(),
          reader.previewResolve(BigInt(taskId), workerShareBps),
        ]);
        const preview = {
          workerGrossUsdc: formatMicroUsdc(split.workerGross),
          workerNetUsdc: formatMicroUsdc(split.workerNet),
          feeUsdc: formatMicroUsdc(split.fee),
          posterRefundUsdc: formatMicroUsdc(split.posterRefund),
        };
        if (task.statusName !== "Disputed")
          return blocked("resolveDispute", taskId, `task status is ${task.statusName}, expected Disputed`, "arbiter", task.disputeReasonHash);
        if (mode === "write" && !sameAddress(client!.account, config.arbiter))
          return blocked("resolveDispute", taskId, "signer is not the escrow arbiter", "arbiter", task.disputeReasonHash);
        return runWrite("resolveDispute", { taskId, workerShareBps, preview }, async () => {
          const tx = await client!.resolveDispute(BigInt(taskId), workerShareBps);
          return { taskId, workerShareBps, preview, txHash: tx.hash, executed: true };
        }, { taskId, actorRole: "arbiter", evidenceDigest: task.disputeReasonHash, amountMicro: task.amount, details: { workerShareBps, preview, evidenceUri: evidenceUri ?? null } });
      },
      {
        name: "sic_resolve_dispute",
        description: "Resolve a disputed SIC task as the escrow arbiter, splitting escrow by workerShareBps (0-10000, fee on worker gross share). Previews the exact split first and blocks fail-closed if the task is not Disputed or the signer is not the arbiter. Sends a transaction in write mode.",
        schema: z.object({
          taskId: taskIdField,
          workerShareBps: z.number().int().min(0).max(10000).describe("Worker gross share in basis points, 0-10000."),
          evidenceUri: z.string().optional().describe("Off-chain evidence location, recorded in the audit trail."),
        }),
      },
    ),
  ];

  const allowedWriteTools =
    roleProfile === null
      ? writeTools
      : writeTools.filter((t) => PROFILE_WRITE_TOOLS[roleProfile].has(t.name));
  return {
    tools: [...readTools, ...allowedWriteTools],
    reader,
    client,
    mode,
    auditTrail,
    roleProfile,
    maxTaskUsdc: maxTaskMicro === null ? null : formatMicroUsdc(maxTaskMicro),
    maxTotalUsdc: spendBudget === null ? null : formatMicroUsdc(spendBudget.maxTotalMicro),
    spendBudget,
  };
}

/**
 * Create LangChain tools for SIC from connection options.
 * Defaults: read-only mode, mainnet refused unless SIC_MAINNET=true.
 */
export async function createSicTools(options: SicToolsOptions): Promise<SicToolset> {
  const mode = options.mode ?? "read-only";
  const allowMainnet = options.allowMainnet ?? mainnetOptedIn();
  const escrow = asAddress(options.escrow, "escrow");
  const usdc = asAddress(options.usdc, "usdc");
  if (mode === "write" && !options.privateKey) {
    throw new Error('mode "write" requires privateKey. Use "read-only" or "dry-run" without one.');
  }
  const reader =
    mode === "write"
      ? await createSicClient({ rpcUrl: options.rpcUrl, escrow, usdc, privateKey: options.privateKey! })
      : await createSicReader({ rpcUrl: options.rpcUrl, escrow, usdc });
  const client = mode === "write" ? (reader as SicClient) : null;
  return createSicToolsFromClients({
    reader,
    client,
    mode,
    allowMainnet,
    auditTrail: options.auditTrail,
    auditTrailPath: options.auditTrailPath,
    verificationPolicy: options.verificationPolicy,
    roleProfile: options.roleProfile,
    maxTaskUsdc: options.maxTaskUsdc,
    maxTotalUsdc: options.maxTotalUsdc,
    budgetLedgerPath: options.budgetLedgerPath,
    spendBudget: options.spendBudget,
    confirmWrite: options.confirmWrite,
    confirmTimeoutMs: options.confirmTimeoutMs,
  });
}
