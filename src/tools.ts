import { tool } from "@langchain/core/tools";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  asAddress,
  createSicClient,
  createSicReader,
  type SicClient,
  type SicReader,
  type TaskView,
} from "sic-escrow-mcp";
import { z } from "zod";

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

export type SicToolsOptions = {
  rpcUrl: string;
  escrow: string;
  usdc: string;
  /** Required for mode "write". Never logged by this package. */
  privateKey?: string;
  mode?: SicToolsMode;
  allowMainnet?: boolean;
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
    status: task.statusName,
    feeBpsSnapshot: task.feeBpsSnapshot,
    specHash: task.specHash,
    resultHash: task.resultHash,
  };
}

const amountField = z
  .string()
  .describe('Task amount in USDC as a decimal string, e.g. "25" or "24.875".');
const taskIdField = z.string().describe('Numeric SIC task id as a string, e.g. "1".');

export type SicToolset = {
  tools: StructuredToolInterface[];
  reader: SicReader;
  client: SicClient | null;
  mode: SicToolsMode;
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
}): SicToolset {
  const mode = args.mode ?? "read-only";
  const allowMainnet = args.allowMainnet ?? mainnetOptedIn();
  assertChainAllowed(args.reader.chainId, allowMainnet);
  if (mode === "write" && !args.client) {
    throw new Error('mode "write" requires a signing client (privateKey).');
  }
  const reader = args.reader;
  const client = args.client ?? null;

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
          "List SIC escrow tasks, optionally filtered by status (Open, Assigned, Submitted, Accepted, Refunded, Cancelled). Read-only, no transaction.",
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
  ];

  if (mode === "read-only") {
    return { tools: readTools, reader, client, mode };
  }

  // In dry-run mode every write tool reports the call it would make and
  // sends nothing. In write mode it calls the SDK client for real.
  async function runWrite(
    action: string,
    params: Record<string, unknown>,
    send: () => Promise<Record<string, unknown>>,
  ): Promise<string> {
    if (mode === "dry-run") {
      return JSON.stringify({ dryRun: true, action, params });
    }
    const result = await send();
    return JSON.stringify({ dryRun: false, action, ...result });
  }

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
      async ({ taskId }: { taskId: string }) =>
        runWrite("claimTask", { taskId }, async () => {
          const tx = await client!.claimTask(BigInt(taskId));
          return { taskId, txHash: tx.hash };
        }),
      {
        name: "sic_claim_task",
        description:
          "Claim an open SIC task as the worker. Sends a transaction in write mode.",
        schema: z.object({ taskId: taskIdField }),
      },
    ),
    tool(
      async ({ taskId, result }: { taskId: string; result: string }) =>
        runWrite("submitResult", { taskId, result }, async () => {
          const tx = await client!.submitResult(BigInt(taskId), result);
          return { taskId, txHash: tx.hash };
        }),
      {
        name: "sic_submit_result",
        description:
          "Submit the result text for a claimed SIC task. Starts the poster review window. Sends a transaction in write mode.",
        schema: z.object({
          taskId: taskIdField,
          result: z.string().min(1).describe("The delivered result text."),
        }),
      },
    ),
    tool(
      async ({ taskId }: { taskId: string }) =>
        runWrite("acceptTask", { taskId }, async () => {
          const tx = await client!.acceptTask(BigInt(taskId));
          return { taskId, txHash: tx.hash };
        }),
      {
        name: "sic_accept_task",
        description:
          "Accept a submitted SIC task as the poster. Pays the worker the task amount minus the protocol fee. Sends a transaction in write mode.",
        schema: z.object({ taskId: taskIdField }),
      },
    ),
    tool(
      async ({ taskId }: { taskId: string }) =>
        runWrite("refundTask", { taskId }, async () => {
          const tx = await client!.refundTask(BigInt(taskId));
          return { taskId, txHash: tx.hash };
        }),
      {
        name: "sic_refund_task",
        description:
          "Refund a SIC task back to the poster where the escrow rules allow it. Sends a transaction in write mode.",
        schema: z.object({ taskId: taskIdField }),
      },
    ),
  ];

  return { tools: [...readTools, ...writeTools], reader, client, mode };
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
  return createSicToolsFromClients({ reader, client, mode, allowMainnet });
}
