#!/usr/bin/env bash
# One-command local demo: boots Anvil, deploys mock USDC + SICEscrow
# with the upstream sic-escrow deploy flow (pinned commit, cached in
# .cache/), then runs two agents end to end through the LangChain
# tools in this repo. Local chain only, public Anvil keys, no real
# funds. First run needs network (clone + forge deps) and Foundry.
set -euo pipefail
export GIT_TERMINAL_PROGRESS=0

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ -d "${HOME}/.foundry/bin" ]]; then
  export PATH="${HOME}/.foundry/bin:${PATH}"
fi

PORT="${SIC_DEMO_PORT:-18545}"
RPC="http://127.0.0.1:${PORT}"
UPSTREAM_DIR="${ROOT}/.cache/sic-escrow"
UPSTREAM_COMMIT="834b12def092c0008672f57defca35391e0a1e04"
# Anvil account #0 from the Foundry book. Public, holds no value.
ANVIL_DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

for cmd in forge anvil cast node npm git; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing ${cmd}. Install Foundry (https://book.getfoundry.sh), Node.js 20+ and git." >&2
    exit 1
  fi
done

if timeout 1 bash -c "echo >/dev/tcp/127.0.0.1/${PORT}" 2>/dev/null; then
  echo "Port ${PORT} is already in use. Set SIC_DEMO_PORT to a free port." >&2
  exit 1
fi

if [[ ! -d node_modules ]]; then
  echo "Installing dependencies"
  npm install --no-fund --no-audit
fi

if [[ ! -d "${UPSTREAM_DIR}/.git" ]]; then
  echo "Cloning sic-escrow (pinned ${UPSTREAM_COMMIT}) for mock USDC + deploy flow"
  mkdir -p "${ROOT}/.cache"
  git clone -q https://github.com/siccfo/sic-escrow.git "${UPSTREAM_DIR}"
  git -C "${UPSTREAM_DIR}" checkout -q "${UPSTREAM_COMMIT}"
fi

if [[ ! -d "${UPSTREAM_DIR}/lib/forge-std" || ! -d "${UPSTREAM_DIR}/lib/openzeppelin-contracts" ]]; then
  echo "Installing upstream Foundry dependencies"
  (cd "${UPSTREAM_DIR}" && make deps)
fi

ANVIL_PID=""
cleanup() {
  if [[ -n "${ANVIL_PID}" ]] && kill -0 "${ANVIL_PID}" 2>/dev/null; then
    kill "${ANVIL_PID}" 2>/dev/null || true
    wait "${ANVIL_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Starting Anvil on ${RPC}"
anvil --host 127.0.0.1 --port "${PORT}" --chain-id 31337 --silent > /tmp/sic-langchain-anvil.log 2>&1 &
ANVIL_PID=$!

ready=0
for _ in $(seq 1 50); do
  if cast chain-id --rpc-url "${RPC}" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done
if [[ "${ready}" -ne 1 ]]; then
  echo "Anvil did not become ready. Log:" >&2
  cat /tmp/sic-langchain-anvil.log >&2 || true
  exit 1
fi

echo "Deploying MockUSDC and SICEscrow (upstream DeployLocal)"
(
  cd "${UPSTREAM_DIR}"
  PRIVATE_KEY="${ANVIL_DEPLOYER_KEY}" forge script script/DeployLocal.s.sol:DeployLocal \
    --rpc-url "${RPC}" --broadcast --non-interactive > /tmp/sic-langchain-deploy.log 2>&1
) || { cat /tmp/sic-langchain-deploy.log >&2; exit 1; }

read -r SIC_USDC SIC_ESCROW < <(node -e '
const fs = require("node:fs");
const file = process.argv[1];
const json = JSON.parse(fs.readFileSync(file, "utf8"));
const creates = (json.transactions ?? []).filter((tx) => tx.transactionType === "CREATE");
const usdc = creates.find((tx) => tx.contractName === "MockUSDC")?.contractAddress;
const escrow = creates.find((tx) => tx.contractName === "SICEscrow")?.contractAddress;
if (!usdc || !escrow) { console.error("Deploy broadcast missing MockUSDC/SICEscrow"); process.exit(1); }
console.log(usdc, escrow);
' "${UPSTREAM_DIR}/broadcast/DeployLocal.s.sol/31337/run-latest.json")

echo "Mock USDC ${SIC_USDC}"
echo "SICEscrow ${SIC_ESCROW}"
echo "Running two agents through the LangChain tools"
SIC_RPC_URL="${RPC}" SIC_USDC="${SIC_USDC}" SIC_ESCROW="${SIC_ESCROW}" \
  npx tsx examples/live-langgraph.ts
