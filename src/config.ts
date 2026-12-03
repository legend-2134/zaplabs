import { Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import bs58 from "bs58";
import { z } from "zod";

export const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
export const WSOL_MINT_STR = WSOL_MINT.toBase58();

export const METEORA_MAX_POSITION_V2_BINS = 69;
export const RECEIPT_TOKEN_DECIMALS = 2;
export const RECEIPT_TOTAL_SUPPLY_RAW = 10_000; // 100.00 (legacy receipt units)
export const APPROX_METEORA_POSITION_RENT_LAMPORTS = Math.round(0.057 * LAMPORTS_PER_SOL);
export const SOL_ESCAPE_MIN_LAMPORTS = 500_000n; // 0.0005 SOL
export const SOL_ESCAPE_MAX_LAMPORTS = 10_000_000n; // 0.01 SOL

export type StrategyName = "BALANCED" | "UPONLY" | "WICK";

/** Maps legacy "TIGHT" DB/API strategy names cleanly to "WICK" so existing records never break. */
export function normalizeStrategyName(raw: string): StrategyName {
  const upper = raw.trim().toUpperCase();
  if (upper === "UPONLY") return "UPONLY";
  if (upper === "WICK" || upper === "TIGHT") return "WICK";
  return "BALANCED";
}

export interface StrategySpec {
  name: StrategyName;
  handle: string;
  label: string;
  rangeLabel: string;
  splitLabel: string;
  /** Fraction of post-rent-skim token amount swapped to WSOL on entry (0.0 - 1.0). */
  solSwapRatio: number;
  /** Target downside price percentage below activeBin (e.g. -0.45 = -45%). */
  minPriceDeltaPct: number;
  /** Target upside price percentage above activeBin (e.g. +0.90 = +90%). */
  maxPriceDeltaPct: number;
  /** Meteora distribution shape: Spot | BidAsk | Curve */
  meteoraStrategy: "Spot" | "BidAsk" | "Curve";
  /** True for UPONLY single-sided upside ladder (starts strictly 1 bin past activeBin). */
  singleSidedUpside?: boolean;
  /** Target downside share of the 68 non-active bins when clamped on narrower binSteps. */
  clampDownsideShare?: number;
  /** Max bin width so the position fits in a single standard PositionV2 account (<= 69 bins). */
  maxBins: number;
  keypair: Keypair;
  publicKey: PublicKey;
  address: string;
}

const booleanEnv = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === "boolean") return val;
    const normalized = val.trim().toLowerCase();
    return normalized === "true" || normalized === "1" || normalized === "yes";
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  // Security: bind to loopback by default; expose only through an authenticated tunnel/proxy.
  HOST: z.string().default("127.0.0.1"),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),

  SOLANA_RPC_URL: z.string().url().default("https://api.mainnet-beta.solana.com"),
  SOLANA_WS_URL: z.string().optional().default(""),
  HELIUS_API_KEY: z.string().optional().default(""),
  HELIUS_WEBHOOK_SECRET: z.string().optional().default(""),
  HELIUS_WEBHOOK_AUTH_HEADER: z.string().optional().default(""),

  LISTENER_MODE: z.enum(["webhook", "poller", "both"]).default("both"),
  RPC_POLLER_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),

  WALLET_BALANCED_PRIVATE_KEY: z.string().optional().default(""),
  WALLET_UPONLY_PRIVATE_KEY: z.string().optional().default(""),
  WALLET_WICK_PRIVATE_KEY: z.string().optional().default(""),
  /** Legacy alias for WALLET_WICK_PRIVATE_KEY so existing .env files keep working seamlessly. */
  WALLET_TIGHT_PRIVATE_KEY: z.string().optional().default(""),
  WALLET_CLAIM_PRIVATE_KEY: z.string().optional().default(""),
  PROTOCOL_FEE_WALLET: z.string().optional().default(""),

  SQLITE_DB_PATH: z.string().default("./data/pump-zap-lp.sqlite"),

  /** Minimum SOL equivalent deposit threshold for existing Meteora DLMM pools. */
  MIN_DEPOSIT_SOL: z.coerce.number().positive().default(0.25),

  /**
   * Anti-grief minimum deposit threshold when NO Meteora DLMM pool exists yet and the engine
   * must deploy a brand-new permissionless LbPair on-chain (prevents dust pool-creation griefing).
   */
  MIN_DEPOSIT_NEW_POOL_SOL: z.coerce.number().positive().default(0.5),

  /**
   * Beta safety cap per zap (in SOL). Deposits exceeding this cap are auto-refunded 100% in raw
   * tokens BEFORE any swap or fee skim, and logged as `REFUNDED_OVER_CAP` in SQLite.
   */
  /** Optional max deposit cap in SOL (0 = uncapped). When > 0, deposits above this cap auto-refund 100% raw tokens before swap. */
  MAX_DEPOSIT_SOL: z.coerce.number().min(0).default(0),
  /** Deployed on-chain Pinocchio non-custodial vault program ID (optional) */
  VAULT_PROGRAM_ID: z.string().optional().default("BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws"),
  /** Route newly opened positions through the non-custodial on-chain Pinocchio vault program */
  USE_ONCHAIN_VAULT: booleanEnv.default(true),
  /** Optional Vercel Blob token for outbound-only public Zap Points snapshot sync */
  BLOB_READ_WRITE_TOKEN: z.string().optional().default(""),

  /**
   * Upfront SOL skim swapped from incoming token on Entry to self-fund:
   * - Meteora PositionV2 account rent (~0.057 SOL)
   * - Priority fees / tx fees / @claimlp ATA pre-creation (~0.008 SOL)
   */
  RENT_SKIM_SOL: z.coerce.number().positive().default(0.065),

  /**
   * Permissionless Meteora DLMM auto-pool deployment when no TOKEN/WSOL pool exists yet.
   * Extra rent skim covers brand-new LbPair (~0.025 SOL) + up to 2 initial bin arrays (~0.143 SOL).
   */
  AUTO_CREATE_MISSING_POOL: booleanEnv.default(true),
  POOL_CREATION_RENT_SKIM_SOL: z.coerce.number().positive().default(0.155),
  NEW_POOL_BIN_STEP: z.coerce.number().int().min(1).max(400).default(100),
  NEW_POOL_FEE_BPS: z.coerce.number().int().min(1).max(1000).default(100),

  /**
   * Boomerang Bookmark carve-out in SOL equivalent (~0.008 SOL worth of the underlying memecoin
   * bounced straight back to the depositor so it stays pinned in Pump.fun mobile app with a live
   * chart and working 50% / Max Send buttons). Capped at `BOOMERANG_MAX_PCT_BPS` (4% = 400 bps).
   */
  BOOMERANG_CARVEOUT_SOL: z.coerce.number().positive().default(0.008),
  BOOMERANG_MAX_PCT_BPS: z.coerce.number().int().min(50).max(1000).default(400),

  /** Deposit fee in basis points (50 bps = 0.5%). Skimmed upfront in SOL on every valid Entry. */
  ENTRY_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(50),

  /** Protocol fee in basis points (100 bps = 1%). Applied on exit / fee-harvest SOL output. */
  PROTOCOL_FEE_BPS: z.coerce.number().int().min(0).max(2000).default(100),

  /** Jupiter swap slippage tolerance in basis points (default 200 bps = 2%). */
  SLIPPAGE_BPS: z.coerce.number().int().min(10).max(5000).default(200),

  PRIORITY_FEE_MICROLAMPORTS: z.coerce.number().int().min(0).default(50_000),
  COMPUTE_UNIT_LIMIT: z.coerce.number().int().min(50_000).max(1_400_000).default(1_200_000),

  /**
   * Rent Accounting Policy on Full Exit:
   * Because the user paid for the Meteora PositionV2 rent (~0.057 SOL) via the upfront
   * `RENT_SKIM_SOL` (0.065 SOL) swap on entry:
   * - `true` (default): When `shouldClaimAndClose` closes the PositionV2 account and recovers
   *   ~0.057 SOL of rent lamports into the strategy wallet, include that recovered rent in the
   *   gross SOL payout returned to the user (minus the 1% `PROTOCOL_FEE_BPS` on total output).
   * - `false`: Retain the recovered ~0.057 SOL rent inside the strategy vault as protocol reserve
   *   and only pay out the withdrawn LP SOL + swap proceeds (minus protocol fee).
   */
  REFUND_POSITION_RENT_TO_USER: booleanEnv.default(true),

  /** Whether to swap claimed token-side fees to SOL during `.99` fee harvest. */
  SWAP_CLAIMED_TOKEN_FEES_TO_SOL: booleanEnv.default(true),

  JUPITER_API_BASE_URL: z.string().url().default("https://api.jup.ag/swap/v1"),
  JUPITER_API_KEY: z.string().optional().default(""),
  METEORA_DLMM_API_URL: z.string().url().default("https://dlmm.datapi.meteora.ag"),

  MONITOR_INTERVAL_MS: z.coerce.number().int().min(1000).default(10_000),
  PUMP_GRADUATION_GUARD_PCT: z.coerce.number().min(50).max(100).default(95),

  // Security hardening knobs (red-team 2026-12-03)
  // Max deviation between the DLMM pool active-bin price and the Jupiter market price before we refuse to LP.
  POOL_PRICE_MAX_DEVIATION_BPS: z.coerce.number().int().min(50).max(5000).default(1500),
  // Minimum time between on-chain fee claims for one position (bookmark is still bounced back).
  FEE_HARVEST_COOLDOWN_MS: z.coerce.number().int().min(0).default(10 * 60 * 1000),
  // Skip the on-chain claim when pending fees are worth less than this (SOL).
  FEE_HARVEST_MIN_SOL: z.coerce.number().min(0).default(0.001),
  // Bookmark sends below this fraction of the boomerang amount are treated as dust (not bounced, no claim).
  FEE_HARVEST_MIN_BOOKMARK_BPS: z.coerce.number().int().min(0).max(8500).default(2500),
  // Sub-minimum deposits worth at least this much (SOL) are refunded instead of silently kept.
  DUST_REFUND_MIN_SOL: z.coerce.number().min(0).default(0.02),
  // Fee-harvest points basis cap: max fee SOL counted per position per day, as bps of entry SOL value.
  FEE_POINTS_DAILY_CAP_BPS: z.coerce.number().int().min(0).max(10_000).default(200),

  DRY_RUN: booleanEnv.default(false),
  ALLOW_EPHEMERAL_WALLETS: booleanEnv.default(false),
});

export interface ClaimWalletSpec {
  handle: string;
  keypair: Keypair;
  publicKey: PublicKey;
  address: string;
}

export interface AppConfig {
  port: number;
  host: string;
  publicBaseUrl: string;
  solanaRpcUrl: string;
  solanaWsUrl?: string;
  heliusApiKey: string;
  heliusWebhookSecret: string;
  heliusWebhookAuthHeader: string;
  listenerMode: "webhook" | "poller" | "both";
  rpcPollerIntervalMs: number;
  sqliteDbPath: string;
  minDepositSol: number;
  minDepositLamports: bigint;
  minDepositNewPoolSol: number;
  minDepositNewPoolLamports: bigint;
  maxDepositSol: number;
  maxDepositLamports: bigint;
  vaultProgramId: string;
  useOnchainVault: boolean;
  blobReadWriteToken: string;
  rentSkimSol: number;
  rentSkimLamports: bigint;
  autoCreateMissingPool: boolean;
  poolCreationRentSkimSol: number;
  poolCreationRentSkimLamports: bigint;
  newPoolBinStep: number;
  newPoolFeeBps: number;
  boomerangCarveOutSol: number;
  boomerangCarveOutLamports: bigint;
  boomerangMaxPctBps: number;
  entryFeeBps: number;
  protocolFeeBps: number;
  slippageBps: number;
  priorityFeeMicroLamports: number;
  computeUnitLimit: number;
  refundPositionRentToUser: boolean;
  swapClaimedTokenFeesToSol: boolean;
  jupiterApiBaseUrl: string;
  jupiterApiKey: string;
  meteoraDlmmApiUrl: string;
  monitorIntervalMs: number;
  pumpGraduationGuardPct: number;
  dryRun: boolean;
  poolPriceMaxDeviationBps: number;
  feeHarvestCooldownMs: number;
  feeHarvestMinLamports: bigint;
  feeHarvestMinBookmarkBps: number;
  dustRefundMinLamports: bigint;
  feePointsDailyCapBps: number;
  protocolFeeWallet: PublicKey;
  strategies: Record<StrategyName, StrategySpec>;
  walletToStrategy: Map<string, StrategySpec>;
  claimWallet: ClaimWalletSpec | null;
  monitoredWallets: Map<string, { handle: string; keypair: Keypair; publicKey: PublicKey; address: string; isClaimOnly: boolean }>;
}

function parseKeypairFromEnv(
  envVarName: string,
  rawValue: string,
  allowEphemeral: boolean
): Keypair {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    if (allowEphemeral) {
      const kp = Keypair.generate();
      console.warn(
        `[config] ${envVarName} not set — generated ephemeral keypair ${kp.publicKey.toBase58()}`
      );
      return kp;
    }
    throw new Error(
      `Missing required environment variable ${envVarName}. Run "bun run generate-wallets" to create strategy keypairs.`
    );
  }

  try {
    // Support JSON byte-array format ([1,2,...]) or Base58 secret key
    if (trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed) as number[];
      return Keypair.fromSecretKey(Uint8Array.from(parsed));
    }
    const decoded = bs58.decode(trimmed);
    return Keypair.fromSecretKey(decoded);
  } catch (err) {
    throw new Error(
      `Invalid secret key in ${envVarName}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function loadConfig(rawEnv: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.parse(rawEnv);
  const allowEphemeral = parsed.ALLOW_EPHEMERAL_WALLETS || parsed.DRY_RUN;

  const balancedKeypair = parseKeypairFromEnv(
    "WALLET_BALANCED_PRIVATE_KEY",
    parsed.WALLET_BALANCED_PRIVATE_KEY,
    allowEphemeral
  );
  const uponlyKeypair = parseKeypairFromEnv(
    "WALLET_UPONLY_PRIVATE_KEY",
    parsed.WALLET_UPONLY_PRIVATE_KEY,
    allowEphemeral
  );
  const wickRawKey =
    parsed.WALLET_WICK_PRIVATE_KEY.trim() || parsed.WALLET_TIGHT_PRIVATE_KEY.trim();
  const wickKeypair = parseKeypairFromEnv(
    "WALLET_WICK_PRIVATE_KEY (or WALLET_TIGHT_PRIVATE_KEY)",
    wickRawKey,
    allowEphemeral
  );

  const strategies: Record<StrategyName, StrategySpec> = {
    BALANCED: {
      name: "BALANCED",
      handle: "@zaplp",
      label: "Wide Chop",
      rangeLabel: "-45% to +90%",
      splitLabel: "80% Token / 20% SOL",
      solSwapRatio: 0.2,
      minPriceDeltaPct: -0.45,
      maxPriceDeltaPct: 0.9,
      meteoraStrategy: "Spot",
      clampDownsideShare: 24 / 68, // ~24 bins below activeBin, ~44 bins above on binStep=100
      maxBins: METEORA_MAX_POSITION_V2_BINS,
      keypair: balancedKeypair,
      publicKey: balancedKeypair.publicKey,
      address: balancedKeypair.publicKey.toBase58(),
    },
    UPONLY: {
      name: "UPONLY",
      handle: "@uponlylp",
      label: "Scale-Out Ladder",
      rangeLabel: "+1% to +150%",
      splitLabel: "100% Token / 0% SOL",
      solSwapRatio: 0.0,
      minPriceDeltaPct: 0.01,
      maxPriceDeltaPct: 1.5,
      meteoraStrategy: "BidAsk",
      singleSidedUpside: true,
      maxBins: 68, // activeBin+1..activeBin+68 (strictly <= 69 PositionV2 bins)
      keypair: uponlyKeypair,
      publicKey: uponlyKeypair.publicKey,
      address: uponlyKeypair.publicKey.toBase58(),
    },
    WICK: {
      name: "WICK",
      handle: "@wicklp",
      label: "Wick Catcher",
      rangeLabel: "-55% to +35%",
      splitLabel: "50% Token / 50% SOL",
      solSwapRatio: 0.5,
      minPriceDeltaPct: -0.55,
      maxPriceDeltaPct: 0.35,
      meteoraStrategy: "BidAsk",
      clampDownsideShare: 45 / 68, // ~45 bins SOL downside, ~23 bins Token upside on binStep=100
      maxBins: METEORA_MAX_POSITION_V2_BINS,
      keypair: wickKeypair,
      publicKey: wickKeypair.publicKey,
      address: wickKeypair.publicKey.toBase58(),
    },
  };

  const walletToStrategy = new Map<string, StrategySpec>();
  const monitoredWallets = new Map<
    string,
    { handle: string; keypair: Keypair; publicKey: PublicKey; address: string; isClaimOnly: boolean }
  >();
  for (const spec of Object.values(strategies)) {
    walletToStrategy.set(spec.address, spec);
    monitoredWallets.set(spec.address, {
      handle: spec.handle,
      keypair: spec.keypair,
      publicKey: spec.publicKey,
      address: spec.address,
      isClaimOnly: false,
    });
  }

  let claimWallet: ClaimWalletSpec | null = null;
  if (parsed.WALLET_CLAIM_PRIVATE_KEY.trim()) {
    const claimKeypair = parseKeypairFromEnv(
      "WALLET_CLAIM_PRIVATE_KEY",
      parsed.WALLET_CLAIM_PRIVATE_KEY,
      false
    );
    claimWallet = {
      handle: "@claimlp",
      keypair: claimKeypair,
      publicKey: claimKeypair.publicKey,
      address: claimKeypair.publicKey.toBase58(),
    };
    monitoredWallets.set(claimWallet.address, {
      handle: claimWallet.handle,
      keypair: claimWallet.keypair,
      publicKey: claimWallet.publicKey,
      address: claimWallet.address,
      isClaimOnly: true,
    });
  }

  const protocolFeeWallet = parsed.PROTOCOL_FEE_WALLET.trim()
    ? new PublicKey(parsed.PROTOCOL_FEE_WALLET.trim())
    : balancedKeypair.publicKey;

  const publicBaseUrl = parsed.PUBLIC_BASE_URL.replace(/\/+$/, "");

  return {
    port: parsed.PORT,
    host: parsed.HOST,
    poolPriceMaxDeviationBps: parsed.POOL_PRICE_MAX_DEVIATION_BPS,
    feeHarvestCooldownMs: parsed.FEE_HARVEST_COOLDOWN_MS,
    feeHarvestMinLamports: BigInt(Math.round(parsed.FEE_HARVEST_MIN_SOL * LAMPORTS_PER_SOL)),
    feeHarvestMinBookmarkBps: parsed.FEE_HARVEST_MIN_BOOKMARK_BPS,
    dustRefundMinLamports: BigInt(Math.round(parsed.DUST_REFUND_MIN_SOL * LAMPORTS_PER_SOL)),
    feePointsDailyCapBps: parsed.FEE_POINTS_DAILY_CAP_BPS,
    publicBaseUrl,
    solanaRpcUrl: parsed.SOLANA_RPC_URL,
    solanaWsUrl: parsed.SOLANA_WS_URL.trim() || undefined,
    heliusApiKey: parsed.HELIUS_API_KEY.trim(),
    heliusWebhookSecret:
      parsed.HELIUS_WEBHOOK_SECRET.trim() || parsed.HELIUS_WEBHOOK_AUTH_HEADER.trim(),
    heliusWebhookAuthHeader:
      parsed.HELIUS_WEBHOOK_SECRET.trim() || parsed.HELIUS_WEBHOOK_AUTH_HEADER.trim(),
    listenerMode: parsed.LISTENER_MODE,
    rpcPollerIntervalMs: parsed.RPC_POLLER_INTERVAL_MS,
    sqliteDbPath: parsed.SQLITE_DB_PATH,
    minDepositSol: parsed.MIN_DEPOSIT_SOL,
    minDepositLamports: BigInt(Math.round(parsed.MIN_DEPOSIT_SOL * LAMPORTS_PER_SOL)),
    minDepositNewPoolSol: parsed.MIN_DEPOSIT_NEW_POOL_SOL,
    minDepositNewPoolLamports: BigInt(
      Math.round(parsed.MIN_DEPOSIT_NEW_POOL_SOL * LAMPORTS_PER_SOL)
    ),
    maxDepositSol: parsed.MAX_DEPOSIT_SOL,
    maxDepositLamports:
      parsed.MAX_DEPOSIT_SOL > 0
        ? BigInt(Math.round(parsed.MAX_DEPOSIT_SOL * LAMPORTS_PER_SOL))
        : 0n,
    vaultProgramId: parsed.VAULT_PROGRAM_ID,
    useOnchainVault: parsed.USE_ONCHAIN_VAULT,
    blobReadWriteToken: parsed.BLOB_READ_WRITE_TOKEN.trim(),
    rentSkimSol: parsed.RENT_SKIM_SOL,
    rentSkimLamports: BigInt(Math.round(parsed.RENT_SKIM_SOL * LAMPORTS_PER_SOL)),
    autoCreateMissingPool: parsed.AUTO_CREATE_MISSING_POOL,
    poolCreationRentSkimSol: parsed.POOL_CREATION_RENT_SKIM_SOL,
    poolCreationRentSkimLamports: BigInt(
      Math.round(parsed.POOL_CREATION_RENT_SKIM_SOL * LAMPORTS_PER_SOL)
    ),
    newPoolBinStep: parsed.NEW_POOL_BIN_STEP,
    newPoolFeeBps: parsed.NEW_POOL_FEE_BPS,
    boomerangCarveOutSol: parsed.BOOMERANG_CARVEOUT_SOL,
    boomerangCarveOutLamports: BigInt(
      Math.round(parsed.BOOMERANG_CARVEOUT_SOL * LAMPORTS_PER_SOL)
    ),
    boomerangMaxPctBps: parsed.BOOMERANG_MAX_PCT_BPS,
    entryFeeBps: parsed.ENTRY_FEE_BPS,
    protocolFeeBps: parsed.PROTOCOL_FEE_BPS,
    slippageBps: parsed.SLIPPAGE_BPS,
    priorityFeeMicroLamports: parsed.PRIORITY_FEE_MICROLAMPORTS,
    computeUnitLimit: parsed.COMPUTE_UNIT_LIMIT,
    refundPositionRentToUser: parsed.REFUND_POSITION_RENT_TO_USER,
    swapClaimedTokenFeesToSol: parsed.SWAP_CLAIMED_TOKEN_FEES_TO_SOL,
    jupiterApiBaseUrl: parsed.JUPITER_API_BASE_URL.replace(/\/+$/, ""),
    jupiterApiKey: parsed.JUPITER_API_KEY.trim(),
    meteoraDlmmApiUrl: parsed.METEORA_DLMM_API_URL.replace(/\/+$/, ""),
    monitorIntervalMs: parsed.MONITOR_INTERVAL_MS,
    pumpGraduationGuardPct: parsed.PUMP_GRADUATION_GUARD_PCT,
    dryRun: parsed.DRY_RUN,
    protocolFeeWallet,
    strategies,
    walletToStrategy,
    claimWallet,
    monitoredWallets,
  };
}

let cachedConfig: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cachedConfig) {
    cachedConfig = loadConfig();
  }
  return cachedConfig;
}

export function resetConfigCache(): void {
  cachedConfig = null;
}

/**
 * Computes the Boomerang Bookmark raw token carve-out (~0.008 SOL worth of `tokenMint` at entry,
 * capped at `maxPctBps` = 4% of `totalTokenRaw`) so the underlying coin stays pinned in the user's
 * Pump.fun mobile app with live chart & 50% / Max Send buttons.
 */
export function calculateBoomerangCarveOutRaw(params: {
  totalTokenRaw: bigint;
  estimatedDepositLamports: bigint;
  carveOutSolLamports: bigint;
  maxPctBps: number;
}): bigint {
  if (params.totalTokenRaw <= 1n || params.estimatedDepositLamports <= 0n) {
    return 0n;
  }
  const targetRaw =
    (params.totalTokenRaw * params.carveOutSolLamports) / params.estimatedDepositLamports;
  const maxRaw = (params.totalTokenRaw * BigInt(params.maxPctBps)) / 10_000n;
  const clamped = targetRaw < maxRaw ? targetRaw : maxRaw;
  return clamped > 0n ? clamped : 1n;
}

/**
 * Computes the upfront SOL swap target on Entry:
 * - `entryFeeLamports`: 0.5% (`entryFeeBps`, default 50 bps) deposit fee on the deposit's SOL value
 * - `totalUpfrontSolTargetLamports`: `rentSkimLamports (0.065 SOL) + entryFeeLamports`
 *
 * Combining rent skim + deposit fee into a single upfront Jupiter swap avoids a second
 * tiny swap (which would waste compute/fees or fail minimum route sizes on 0.25-0.3 SOL deposits).
 */
export function calculateEntryFeeAndRentLamports(params: {
  estimatedDepositLamports: bigint;
  rentSkimLamports: bigint;
  entryFeeBps: number;
}): {
  entryFeeLamports: bigint;
  rentSkimLamports: bigint;
  totalUpfrontSolTargetLamports: bigint;
} {
  const entryFeeLamports =
    (params.estimatedDepositLamports * BigInt(params.entryFeeBps)) / 10_000n;
  return {
    entryFeeLamports,
    rentSkimLamports: params.rentSkimLamports,
    totalUpfrontSolTargetLamports: params.rentSkimLamports + entryFeeLamports,
  };
}

/**
 * Computes net SOL payout and protocol fee from gross withdrawn SOL + recovered rent.
 *
 * Rent math:
 * - If `refundPositionRentToUser` is `true` and `isFullExit` is `true`, recovered position rent
 *   is included in `totalGrossLamports` and subject to the standard `protocolFeeBps` (1%).
 * - If `refundPositionRentToUser` is `false`, recovered rent is excluded from user payout and
 *   retained by the strategy vault.
 */
export function calculateExitPayoutMath(params: {
  withdrawnSolLamports: bigint;
  recoveredRentLamports: bigint;
  isFullExit: boolean;
  refundPositionRentToUser: boolean;
  protocolFeeBps: number;
}): {
  grossOutputLamports: bigint;
  rentIncludedLamports: bigint;
  protocolFeeLamports: bigint;
  netUserPayoutLamports: bigint;
} {
  const rentIncludedLamports =
    params.isFullExit && params.refundPositionRentToUser ? params.recoveredRentLamports : 0n;
  const grossOutputLamports = params.withdrawnSolLamports + rentIncludedLamports;
  const protocolFeeLamports = (grossOutputLamports * BigInt(params.protocolFeeBps)) / 10_000n;
  const netUserPayoutLamports =
    grossOutputLamports > protocolFeeLamports ? grossOutputLamports - protocolFeeLamports : 0n;

  return {
    grossOutputLamports,
    rentIncludedLamports,
    protocolFeeLamports,
    netUserPayoutLamports,
  };
}
