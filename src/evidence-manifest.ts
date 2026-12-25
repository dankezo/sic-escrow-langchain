import { createHash } from "node:crypto";

/**
 * Evidence manifest binding delivered files to one SIC task.
 *
 * The worker submits the canonical manifest JSON as the result text,
 * so hashPayload(manifestJson) is the on-chain resultHash. Before
 * payout the poster supplies the same manifest plus the delivered
 * file contents; verification re-hashes every file (SHA-256) and
 * checks the manifest is bound to this chain, escrow, task and spec.
 * Any missing, extra, duplicated, unsafe-pathed or altered file
 * fails closed. This proves delivered bytes match the submission;
 * it is not a quality or security guarantee about the contents.
 */
export const EVIDENCE_MANIFEST_SCHEMA = "sic-evidence-manifest/v1";

export type EvidenceFileInput = { path: string; content: string };
export type EvidenceManifestFile = { path: string; sha256: string; sizeBytes: number };
export type EvidenceManifest = {
  schema: typeof EVIDENCE_MANIFEST_SCHEMA;
  chainId: number;
  escrow: string;
  taskId: string;
  specHash: string;
  files: EvidenceManifestFile[];
};
export type EvidenceManifestContext = {
  chainId: number;
  escrow: string;
  taskId: string;
  specHash: string;
};
export type EvidenceManifestCheck = { name: string; ok: boolean; detail: string };
export type EvidenceManifestResult = {
  ok: boolean;
  checks: EvidenceManifestCheck[];
  failures: string[];
  manifestDigest: string | null;
};

const SHA256 = /^[0-9a-f]{64}$/;
const HEX64 = /^0x[0-9a-fA-F]{64}$/;

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function unsafePath(path: string): boolean {
  return (
    !path.trim() ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

export function buildEvidenceManifest(
  context: EvidenceManifestContext,
  files: EvidenceFileInput[],
): { manifest: EvidenceManifest; manifestJson: string } {
  if (files.length === 0) throw new Error("Evidence manifest needs at least one file.");
  const seen = new Set<string>();
  const entries = files.map((file) => {
    if (unsafePath(file.path)) throw new Error(`Unsafe evidence path: ${file.path}`);
    if (seen.has(file.path)) throw new Error(`Duplicate evidence path: ${file.path}`);
    seen.add(file.path);
    return {
      path: file.path,
      sha256: sha256Hex(file.content),
      sizeBytes: Buffer.byteLength(file.content, "utf8"),
    };
  }).sort((a, b) => a.path.localeCompare(b.path));
  const manifest: EvidenceManifest = {
    schema: EVIDENCE_MANIFEST_SCHEMA,
    chainId: context.chainId,
    escrow: context.escrow.toLowerCase(),
    taskId: context.taskId,
    specHash: context.specHash.toLowerCase(),
    files: entries,
  };
  return { manifest, manifestJson: JSON.stringify(manifest) };
}

export function verifyEvidenceManifest(
  manifestJson: string,
  deliveredFiles: EvidenceFileInput[],
  context: EvidenceManifestContext,
): EvidenceManifestResult {
  const checks: EvidenceManifestCheck[] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  let manifest: Partial<EvidenceManifest> | null = null;
  try {
    manifest = JSON.parse(manifestJson) as Partial<EvidenceManifest>;
    check("manifest-json", true, "manifest parses as JSON");
  } catch {
    check("manifest-json", false, "manifest is not valid JSON");
  }
  if (!manifest || typeof manifest !== "object") {
    const failures = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
    return { ok: false, checks, failures, manifestDigest: null };
  }
  check("manifest-schema", manifest.schema === EVIDENCE_MANIFEST_SCHEMA, `schema ${String(manifest.schema)}`);
  check("manifest-chain", manifest.chainId === context.chainId, `manifest chain ${String(manifest.chainId)}, expected ${context.chainId}`);
  check(
    "manifest-escrow",
    typeof manifest.escrow === "string" && manifest.escrow.toLowerCase() === context.escrow.toLowerCase(),
    `manifest escrow ${String(manifest.escrow)}, expected ${context.escrow}`,
  );
  check("manifest-task", manifest.taskId === context.taskId, `manifest task ${String(manifest.taskId)}, expected ${context.taskId}`);
  check(
    "manifest-spec",
    typeof manifest.specHash === "string" && HEX64.test(manifest.specHash) &&
      manifest.specHash.toLowerCase() === context.specHash.toLowerCase(),
    `manifest specHash ${String(manifest.specHash)}, expected ${context.specHash}`,
  );

  const listed = Array.isArray(manifest.files) ? manifest.files : [];
  check("manifest-files-present", listed.length > 0, `${listed.length} files listed`);
  const listedByPath = new Map<string, EvidenceManifestFile>();
  for (const entry of listed) {
    const validShape = entry && typeof entry.path === "string" && typeof entry.sha256 === "string" &&
      Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes >= 0;
    check(`manifest-entry:${String(entry?.path)}`, Boolean(validShape), validShape ? "entry shape valid" : "entry shape invalid");
    if (!validShape) continue;
    check(`manifest-path-safe:${entry.path}`, !unsafePath(entry.path), unsafePath(entry.path) ? "unsafe path" : "path safe");
    check(`manifest-duplicate:${entry.path}`, !listedByPath.has(entry.path), listedByPath.has(entry.path) ? "duplicate path" : "path unique");
    check(`manifest-sha256-format:${entry.path}`, SHA256.test(entry.sha256), "sha256 must be 64 lowercase hex");
    listedByPath.set(entry.path, entry);
  }

  const deliveredByPath = new Map<string, EvidenceFileInput>();
  for (const file of deliveredFiles) {
    check(`delivered-path-safe:${file.path}`, !unsafePath(file.path), unsafePath(file.path) ? "unsafe path" : "path safe");
    check(`delivered-duplicate:${file.path}`, !deliveredByPath.has(file.path), deliveredByPath.has(file.path) ? "duplicate path" : "path unique");
    deliveredByPath.set(file.path, file);
  }
  for (const [path, entry] of listedByPath) {
    const delivered = deliveredByPath.get(path);
    check(`delivered-present:${path}`, Boolean(delivered), delivered ? "file delivered" : "listed file missing");
    if (!delivered) continue;
    const actualHash = sha256Hex(delivered.content);
    const actualSize = Buffer.byteLength(delivered.content, "utf8");
    check(`delivered-sha256:${path}`, actualHash === entry.sha256, actualHash === entry.sha256 ? "sha256 matches" : `expected ${entry.sha256}, actual ${actualHash}`);
    check(`delivered-size:${path}`, actualSize === entry.sizeBytes, `expected ${entry.sizeBytes} bytes, actual ${actualSize}`);
  }
  for (const path of deliveredByPath.keys()) {
    check(`delivered-listed:${path}`, listedByPath.has(path), listedByPath.has(path) ? "file listed in manifest" : "extra file not in manifest");
  }

  const failures = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  return {
    ok: failures.length === 0,
    checks,
    failures,
    manifestDigest: `0x${sha256Hex(manifestJson)}`,
  };
}
