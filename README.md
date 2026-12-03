# ZapLabs

**1-Send Meteora DLMM Liquidity Engine & Non-Custodial Pinocchio Solana Vault for Pump.fun.**

> Website: **[zaplabs.fun](https://www.zaplabs.fun)** · Program: **[`BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws`](https://solscan.io/account/BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws)**

ZapLabs lets any Pump.fun mobile or web user deploy, harvest, and close concentrated **Meteora DLMM** liquidity positions with **zero wallet connect** — just a native in-app token send to one of three strategy handles.

---

## How It Works

1. **Send any Pump.fun coin** (`0.25+ SOL` for existing pools, `0.40+ SOL` if auto-deploying a missing pool) to one of the three strategy handles:
   - **`@zaplp`** (`G2doa6eXEGmRBz3ghjZWay7oLGfi6h9qeVNY95Z19Hqq`) — Balanced **50/50 Spot** across 69 bins (2% / 200 bps bin step).
   - **`@uponlylp`** (`8ds45dTdAogcHXig6Ay6HRSc4vAhjcnmThndknHdF4EQ`) — **Single-Sided Token BidAsk** above spot to scale out into pumps while farming swap fees.
   - **`@wicklp`** (`7YeP9CQxw7cG1BLaz1D2pZKPQd5KDcv4ZSrjDnsCzJm6`) — **50/50 U-Shaped BidAsk** concentrating liquidity on the outer range edges to farm volatile wicks.
2. **Keep your tiny bookmark (`~0.008 SOL`)**:
   - The engine bounces back a tiny bookmark slice of your coin right after opening your on-chain **Pinocchio Vault PDA** position.
3. **Manage with 1 tap — still zero wallet connect**:
   - Send **50%** of your bookmark back to the same handle → **Harvests 100% of accrued SOL/token swap fees** straight to your wallet and bounces the bookmark back.
   - Send **Max** of your bookmark back to the same handle → **Closes the DLMM position**, unwraps WSOL, and settles all principal + fees straight to your wallet.
4. **Track live on-chain**:
   - Paste your Solana / Pump.fun wallet into **[zaplabs.fun](https://www.zaplabs.fun)** to inspect live Pinocchio Vault PDA positions and **Season 01 Zap Points (2.0x Genesis)** without connecting a wallet.

---

## On-Chain Pinocchio Vault Program (`program/`)

Every user position is owned by a deterministic **Per-Owner Vault PDA** (`["vault", owner, mint]`) enforced on-chain by our `#![no_std]` Rust **Pinocchio** program (`29.62 KB` SBF binary).

| Resource | Address |
| :--- | :--- |
| **Mainnet Program ID** | [`BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws`](https://solscan.io/account/BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws) |
| **Config PDA** | [`9SQR22rk728iuWGdteeGsoFCSa51jQcYCGti9Z82zS8d`](https://solscan.io/account/9SQR22rk728iuWGdteeGsoFCSa51jQcYCGti9Z82zS8d) |
| **Source Code** | [`program/src/lib.rs`](./program/src/lib.rs) |

### On-Chain Security Invariants

- **Strict Per-Owner Custody:** Every Meteora DLMM `PositionV2` is owned by the user's `VaultState` PDA (`["vault", owner, mint]`), never a pooled hot wallet.
- **Hard-Capped Protocol Fee (`<= 200 bps`):** Enforced in program bytecode (`MAX_FEE_BPS = 200`); the engine charges `0.50%` on entry and `0.50%` on exit.
- **Whitelisted Meteora CPIs Only:** `ExecuteMeteoraCpi` strictly verifies the Meteora DLMM program ID and an explicit allowlist of Meteora Anchor discriminators (`initialize_position`, `add_liquidity*`, `claim_fee*`, `remove_liquidity*`, `close_position*`), plus strict anti-rug destination and rent-receiver checks.
- **Permissionless Owner Self-Exit (`0% Fee`):** The position `owner` can directly sign `ExecuteMeteoraCpi`, `SweepTokenToOwner`, `UnwrapWsolToOwner`, and `CloseVaultTokenAccount` at any time without keeper involvement and with zero fee.
- **95% Graduation Guard:** Unbonded Pump.fun tokens below 95% bonding curve progress are auto-refunded (`<= 5s`) so liquidity only deploys on graduated or near-graduated pools.

---

## Repository Layout

```text
.
├── program/                  # #![no_std] Pinocchio Solana Vault program (Rust)
│   ├── Cargo.toml
│   └── src/lib.rs            # VaultState PDA, Config PDA, Meteora CPI firewall & settlement
├── src/                      # Bun + TypeScript keeper & routing engine
│   ├── index.ts              # HTTP API (/health, /points, /positions) + listeners
│   ├── config.ts             # Environment & strategy configuration
│   ├── db/schema.ts          # SQLite persistence (positions, transfers, points)
│   ├── engine/
│   │   ├── router.ts         # Deposit / 50% Harvest / Max Exit classifier
│   │   ├── entry.ts          # Quote, 50/50 Jupiter swap, Vault PDA & DLMM open
│   │   ├── exit.ts           # Bookmark match, Fee Harvest & Full Exit settlement
│   │   ├── points.ts         # Season 01 Zap Points (2.0x Genesis) engine
│   │   └── pointsSync.ts     # Outbound-only Vercel Blob snapshot publisher
│   ├── listeners/            # Helius Webhook + RPC Polling fallback
│   ├── services/             # Meteora DLMM, Pinocchio Vault client, Jupiter, Pump curve
│   └── workers/monitor.ts    # Periodic position sync & passive points accrual
├── web/                      # Swiss Monolith frontend (Vite + React + Tailwind + Vercel API)
│   ├── api/wallet.ts         # Live on-chain Vault PDA + Zap Points serverless endpoint
│   └── src/                  # UI components, interactive DLMM bin chart, brand assets
├── tests/                    # Bun unit & integration tests (engine + points)
└── scripts/                  # Localnet SBF test suite & math verification utilities
```

---

## Local Development & Testing

### Prerequisites
- [Bun](https://bun.sh) `>= 1.2`
- [Rust + Solana Agave CLI](https://solana.com/docs/intro/installation) (for building/testing `program/`)

### 1. Backend Engine & Unit Tests

```bash
bun install
cp .env.example .env
bun run typecheck
bun test
```

### 2. Pinocchio On-Chain Program Build & SBF Localnet Test Suite

```bash
cd program
cargo build-sbf
cd ..
bun run scripts/test-vault-program-localnet.ts
```

### 3. Frontend (`zaplabs.fun`)

```bash
cd web
bun install
bun run dev
```

---

## Season 01 Zap Points (2.0x Genesis)

Every on-chain LP action earns **Season 01 Zap Points** (all multiplied by `2.0x` during Genesis):
- **Open Liquidity:** `100 pts / SOL` deposited
- **Deploy Missing Pool:** `+500 pts` Pioneer bonus
- **Active Holding:** `20 pts / SOL / day` while your position stays open
- **Fee Harvest:** `250 pts / SOL` of swap fees harvested

---

## License

MIT — see [LICENSE](./LICENSE).
