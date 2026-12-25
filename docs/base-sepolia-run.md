# Base Sepolia run (2026-12-25)

Chain 84532 via https://sepolia.base.org. Fresh testnet deployment of
the current upstream contracts (pinned commit in scripts/demo.sh):
MockUSDC (public mint, no value) and SICEscrow-0.3.0, fee 50 bps,
review window 3 days. Poster is the Rem worker testnet wallet;
worker/arbiter/treasury are throwaway testnet wallets funded with
0.00005 Sepolia ETH each for gas. No mainnet funds were touched.
Reproduce with examples/base-sepolia.ts and the SIC_* env vars it
documents.

Contracts:
- MockUSDC `0x166078a5a97cb9f9fc396eaf531f6a980d50a4c7`, deploy tx https://sepolia.basescan.org/tx/0x03ac8a726c652eabdd9a63adf489065c96e021fe5816581e4bb47be2403cfcb1 (block 76298088)
- SICEscrow `0xeac409d0580cd911bc7105746cb456e90fb8df44`, deploy tx https://sepolia.basescan.org/tx/0xc2ca9280511cb82e5c1c6ca479ac09f2a2a4936dc1578067dccb64868b5e3196 (block 76298104)

Task 1, accept path, 2 USDC (poster 10 -> 8, worker 0 -> 1.99, treasury 0 -> 0.01):
- post https://sepolia.basescan.org/tx/0xe5f597509b33c3d8c529cacf0f3e434fe8873301db47384e80328ae4d45ac7f1
- assign https://sepolia.basescan.org/tx/0x5a29d37e086cb03c1180c495640dc79b4329f67e9b00a0e95d2eb8c67195f0a8
- submit https://sepolia.basescan.org/tx/0x211f73079517f07ae24dec72d7ddb663a2f844c0e2b452f49f298533732621e7
- verify_submission ok=true (read-only, no tx)
- accept https://sepolia.basescan.org/tx/0x01b35b71cf99b72a65129a4045b70f9928713ac5e6c9e2a88888a5680f511939

Task 2, dispute/resolve path, 2 USDC at 6000 bps worker share
(worker +1.194, treasury +0.006, poster refunded 0.8):
- post https://sepolia.basescan.org/tx/0xec97411642a456cb5c4e084087378e34c5cd2624f53a40731e1ec0ac4ea35af9
- claim https://sepolia.basescan.org/tx/0x6c70c283144c33a1ec14e0922e6574f149483efffc6b4be293479377513ac6ba
- submit https://sepolia.basescan.org/tx/0xb7514e4e983a78421e0a02cdd9099ae28e5abec6cc3a38c44322007f0a20b2f1
- dispute https://sepolia.basescan.org/tx/0x4f11b016b43c540d2bf65d0ef6e798c8d674781503e328fa58b763a4363f39e0
- preview_resolve workerNet=1.194 fee=0.006 posterRefund=0.8 (read-only)
- resolve as poster: blocked fail-closed, signer is not the escrow arbiter, nothing sent
- resolve as arbiter https://sepolia.basescan.org/tx/0xb5b7e550470d2dbd9e294ae056b69b0ae338a40a6421feab4aa9506a898d1633

Final: poster=6.8 worker=3.184 treasury=0.016 mock USDC, task 1
Accepted, task 2 Resolved, poster audit trail 8 records valid=true.
All balance asserts exact; the script exits non-zero on any mismatch.
