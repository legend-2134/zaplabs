import DLMM, {
  ActivationType,
  StrategyType,
  createProgram,
  deriveCustomizablePermissionlessLbPair,
  type LbPosition,
  type StrategyParameters,
} from "@meteora-ag/dlmm";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import {
  METEORA_MAX_POSITION_V2_BINS,
  WSOL_MINT,
  WSOL_MINT_STR,
  type AppConfig,
  type StrategySpec,
} from "../config";
import { fetchPumpBondingCurveState } from "./pumpCurve";
import {
  buildCloseVaultTokenAccountIx,
  buildInitPositionVaultIx,
  buildSettleSolToOwnerIx,
  buildSweepTokenToOwnerIx,
  derivePositionVaultPda,
  translateMeteoraInstructionsForVault,
} from "./vaultProgram";

export interface MeteoraPoolSummary {
  address: string;
  name: string;
  mintX: string;
  mintY: string;
  binStep: number;
  baseFeePercentage: number;
  liquidityUsd: number;
  volume24hUsd: number;
  isTokenX: boolean;
  wasNewlyCreated?: boolean;
  createSignature?: string;
}

export interface ComputedBinRange {
  minBinId: number;
  maxBinId: number;
  binCount: number;
  activeBinId: number;
  strategyType: StrategyType;
  singleSidedX?: boolean;
}

export interface OpenPositionResult {
  positionPubkey: PublicKey;
  vaultPda?: string;
  signature: string;
  lowerBinId: number;
  upperBinId: number;
  activeBinId: number;
}

export interface VaultSettlementResult {
  signatures: string[];
  ownerSolReceivedLamports: bigint;
  treasuryFeeLamports: bigint;
  tokensSweptRaw: bigint;
}

export interface RemoveLiquidityResult {
  signatures: string[];
}

export interface ClaimFeesResult {
  signatures: string[];
}

function toMeteoraStrategyType(name: StrategySpec["meteoraStrategy"]): StrategyType {
  switch (name) {
    case "Spot":
      return StrategyType.Spot;
    case "Curve":
      return StrategyType.Curve;
    case "BidAsk":
      return StrategyType.BidAsk;
  }
}

/**
 * Computes Meteora DLMM bin bounds [minBinId, maxBinId] for a given strategy,
 * strictly enforcing `binCount <= METEORA_MAX_POSITION_V2_BINS` (69) so every
 * position fits in a single standard `PositionV2` account without extra rent.
 *
 * Handles both standard `TOKEN/WSOL` (`isTokenX = true`) and inverted
 * `WSOL/TOKEN` (`isTokenX = false`) pools.
 */
export function computeStrategyBinRange(params: {
  strategy: StrategySpec;
  activeBinId: number;
  binStep: number;
  isTokenX: boolean;
}): ComputedBinRange {
  const { strategy, activeBinId, binStep, isTokenX } = params;
  const maxBins = Math.min(strategy.maxBins, METEORA_MAX_POSITION_V2_BINS);
  const strategyType = toMeteoraStrategyType(strategy.meteoraStrategy);
  const stepRatio = 1 + Math.max(1, binStep) / 10_000;
  const logStep = Math.log(stepRatio);

  // UPONLY: strictly single-sided token BidAsk ladder starting 1 bin past activeBin up to +150%
  if (strategy.singleSidedUpside) {
    const rawUpMultiplier = Math.max(1.05, 1 + strategy.maxPriceDeltaPct);
    const targetUpBins = Math.max(1, Math.round(Math.log(rawUpMultiplier) / logStep));
    const clampedSpan = Math.min(targetUpBins, maxBins);

    if (isTokenX) {
      const minBinId = activeBinId + 1;
      const maxBinId = minBinId + clampedSpan - 1;
      return {
        minBinId,
        maxBinId,
        binCount: maxBinId - minBinId + 1,
        activeBinId,
        strategyType,
        singleSidedX: true,
      };
    } else {
      // Inverted WSOL/TOKEN pool: higher token price means lower bin IDs
      const maxBinId = activeBinId - 1;
      const minBinId = maxBinId - clampedSpan + 1;
      return {
        minBinId,
        maxBinId,
        binCount: maxBinId - minBinId + 1,
        activeBinId,
        strategyType,
        singleSidedX: false,
      };
    }
  }

  // Percentage-based two-sided straddle (BALANCED: -45%..+90% Spot, WICK: -55%..+35% BidAsk)
  const rawDownMultiplier = Math.max(0.05, 1 + strategy.minPriceDeltaPct);
  const rawUpMultiplier = Math.max(1.01, 1 + strategy.maxPriceDeltaPct);

  let downBins = Math.max(1, Math.round(Math.abs(Math.log(rawDownMultiplier) / logStep)));
  let upBins = Math.max(1, Math.round(Math.abs(Math.log(rawUpMultiplier) / logStep)));

  // Clamp total bins (downBins + activeBin + upBins) <= maxBins (69)
  const maxSideSum = maxBins - 1;
  if (downBins + upBins > maxSideSum) {
    const ratioDown =
      strategy.clampDownsideShare !== undefined
        ? strategy.clampDownsideShare
        : downBins / (downBins + upBins);
    downBins = Math.max(1, Math.min(maxSideSum - 1, Math.round(maxSideSum * ratioDown)));
    upBins = Math.max(1, maxSideSum - downBins);
  }

  let minBinId: number;
  let maxBinId: number;
  if (isTokenX) {
    minBinId = activeBinId - downBins;
    maxBinId = activeBinId + upBins;
  } else {
    // Inverted pool: token upside is toward lower bin IDs, SOL downside toward higher bin IDs
    minBinId = activeBinId - upBins;
    maxBinId = activeBinId + downBins;
  }

  return {
    minBinId,
    maxBinId,
    binCount: maxBinId - minBinId + 1,
    activeBinId,
    strategyType,
  };
}

function normalizePoolItem(raw: Record<string, unknown>, tokenMint: string): MeteoraPoolSummary | null {
  const address = String(raw.address ?? raw.pool_address ?? raw.pubkey ?? "");
  const tokenXObj = raw.token_x as Record<string, unknown> | undefined;
  const tokenYObj = raw.token_y as Record<string, unknown> | undefined;

  const mintX = String(raw.mint_x ?? tokenXObj?.address ?? "");
  const mintY = String(raw.mint_y ?? tokenYObj?.address ?? "");

  if (!address || !mintX || !mintY) return null;

  const isTokenX = mintX === tokenMint && mintY === WSOL_MINT_STR;
  const isTokenY = mintY === tokenMint && mintX === WSOL_MINT_STR;
  if (!isTokenX && !isTokenY) return null;

  if (raw.is_blacklisted === true || raw.hide === true) return null;

  const poolConfig = raw.pool_config as Record<string, unknown> | undefined;
  const volumeObj = raw.volume as Record<string, unknown> | undefined;

  const binStep = Number(raw.bin_step ?? poolConfig?.bin_step ?? 100);
  const baseFeePercentage = Number(
    raw.base_fee_percentage ?? poolConfig?.base_fee_pct ?? 0.25
  );
  const liquidityUsd = Number(raw.liquidity ?? raw.tvl ?? 0) || 0;
  const volume24hUsd =
    Number(raw.trade_volume_24h ?? volumeObj?.["24h"] ?? raw.volume_24h ?? 0) || 0;

  return {
    address,
    name: String(raw.name ?? `${mintX.slice(0, 4)}-${mintY.slice(0, 4)}`),
    mintX,
    mintY,
    binStep,
    baseFeePercentage,
    liquidityUsd,
    volume24hUsd,
    isTokenX,
  };
}

function basePoolScore(pool: MeteoraPoolSummary): number {
  return pool.liquidityUsd * 0.65 + pool.volume24hUsd * 0.35;
}

/**
 * Trench-meta Meteora DLMM pool selector:
 * - Prefers pools with `binStep >= 80` (ideally `100` or `125`) so a single 69-bin `PositionV2`
 *   covers wide memecoin swings without extra bin-extension rent.
 * - Only overrides with a narrower pool (`binStep < 80`) if that pool has `> 5x` the liquidity+volume
 *   score of the best `binStep >= 80` pool!
 */
export function selectBestDlmmPool(candidates: MeteoraPoolSummary[]): MeteoraPoolSummary | null {
  if (candidates.length === 0) return null;

  const widePools = candidates.filter((p) => p.binStep >= 80);
  const narrowPools = candidates.filter((p) => p.binStep < 80);

  if (widePools.length > 0) {
    widePools.sort((a, b) => {
      const aIdeal = a.binStep === 100 || a.binStep === 125 ? 1.15 : 1.0;
      const bIdeal = b.binStep === 100 || b.binStep === 125 ? 1.15 : 1.0;
      return basePoolScore(b) * bIdeal - basePoolScore(a) * aIdeal;
    });
    const bestWide = widePools[0];

    if (narrowPools.length > 0) {
      narrowPools.sort((a, b) => basePoolScore(b) - basePoolScore(a));
      const bestNarrow = narrowPools[0];
      if (basePoolScore(bestNarrow) > basePoolScore(bestWide) * 5) {
        return bestNarrow;
      }
    }

    return bestWide;
  }

  narrowPools.sort((a, b) => basePoolScore(b) - basePoolScore(a));
  return narrowPools[0];
}

/**
 * Checks on-chain for an already-deployed customizable permissionless Meteora DLMM pool
 * (catches newly deployed pools immediately before Meteora Datapi indexes them).
 */
export async function findOnChainCustomizablePool(
  connection: Connection,
  tokenMint: string
): Promise<MeteoraPoolSummary | null> {
  try {
    const mintPubkey = new PublicKey(tokenMint);
    const program = createProgram(connection);
    const [pairXY] = deriveCustomizablePermissionlessLbPair(
      mintPubkey,
      WSOL_MINT,
      program.programId
    );
    const [pairYX] = deriveCustomizablePermissionlessLbPair(
      WSOL_MINT,
      mintPubkey,
      program.programId
    );

    const accounts = await connection.getMultipleAccountsInfo([pairXY, pairYX], "confirmed");
    const foundPubkey = accounts[0] ? pairXY : accounts[1] ? pairYX : null;
    if (!foundPubkey) return null;

    const dlmm = await DLMM.create(connection, foundPubkey);
    const isTokenX = !dlmm.tokenX.publicKey.equals(WSOL_MINT);
    return {
      address: foundPubkey.toBase58(),
      name: `${tokenMint.slice(0, 4)}-SOL`,
      mintX: dlmm.tokenX.publicKey.toBase58(),
      mintY: dlmm.tokenY.publicKey.toBase58(),
      binStep: dlmm.lbPair.binStep,
      baseFeePercentage: Number(dlmm.lbPair.parameters.baseFactor) / 10_000,
      liquidityUsd: 0,
      volume24hUsd: 0,
      isTokenX,
      wasNewlyCreated: false,
    };
  } catch {
    return null;
  }
}

/**
 * Discovers the best TOKEN / WSOL Meteora DLMM pool via `dlmm.datapi.meteora.ag/pools`,
 * falling back to legacy `dlmm-api.meteora.ag` and finally direct on-chain PDA lookup
 * for freshly created permissionless pools not yet indexed by Datapi.
 */
export async function findBestDlmmPool(
  config: AppConfig,
  tokenMint: string,
  connection?: Connection
): Promise<MeteoraPoolSummary | null> {
  const candidates: MeteoraPoolSummary[] = [];

  // Primary: Meteora Datapi v2 (`https://dlmm.datapi.meteora.ag/pools`)
  try {
    const url = new URL(`${config.meteoraDlmmApiUrl}/pools`);
    url.searchParams.set("query", tokenMint);
    url.searchParams.set("page_size", "50");

    const res = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
    });

    if (res.ok) {
      const json = (await res.json()) as {
        data?: Array<Record<string, unknown>>;
        pools?: Array<Record<string, unknown>>;
      } | Array<Record<string, unknown>>;

      const rows = Array.isArray(json)
        ? json
        : Array.isArray(json.data)
          ? json.data
          : Array.isArray(json.pools)
            ? json.pools
            : [];

      for (const row of rows) {
        const normalized = normalizePoolItem(row, tokenMint);
        if (normalized) candidates.push(normalized);
      }
    }
  } catch (err) {
    console.warn(
      `[meteora] Primary datapi lookup failed for ${tokenMint}:`,
      err instanceof Error ? err.message : String(err)
    );
  }

  // Fallback: Legacy Meteora DLMM pair groups API
  if (candidates.length === 0) {
    try {
      const fallbackUrl = new URL("https://dlmm-api.meteora.ag/pair/all_by_groups");
      fallbackUrl.searchParams.set("search_term", tokenMint);
      fallbackUrl.searchParams.set("limit", "25");

      const res = await fetch(fallbackUrl.toString(), {
        headers: { Accept: "application/json" },
      });

      if (res.ok) {
        const json = (await res.json()) as {
          groups?: Array<{ pairs?: Array<Record<string, unknown>> }>;
        };
        for (const group of json.groups ?? []) {
          for (const pair of group.pairs ?? []) {
            const normalized = normalizePoolItem(pair, tokenMint);
            if (normalized) candidates.push(normalized);
          }
        }
      }
    } catch (err) {
      console.warn(
        `[meteora] Fallback pair lookup failed for ${tokenMint}:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  if (candidates.length === 0) {
    if (connection && !config.dryRun) {
      return findOnChainCustomizablePool(connection, tokenMint);
    }
    return null;
  }

  return selectBestDlmmPool(candidates);
}

/**
 * Permissionlessly deploys a brand-new `TOKEN / WSOL` Meteora DLMM pool on-chain using
 * `DLMM.createCustomizablePermissionlessLbPair2` (supports both SPL Token and Token-2022 mints!).
 *
 * Pricing:
 * - Uses `pricePerLamport` (`lamportsSOL / rawTokenUnits`) from Jupiter Swap v1 valuation,
 *   falling back to the Pump.fun bonding curve (`virtualSolReserves / virtualTokenReserves`).
 * - Derives exact `activeId = DLMM.getBinIdFromPrice(pricePerLamport, binStep, true)`.
 * - Idempotent: if the customizable permissionless PDA already exists on-chain, returns it directly.
 */
export async function createPoolIfMissing(
  connection: Connection,
  config: AppConfig,
  params: {
    tokenMint: PublicKey;
    payer: Keypair;
    pricePerLamport?: number;
    initialBinStep?: number;
    baseFeeBps?: number;
  }
): Promise<MeteoraPoolSummary | null> {
  if (!config.autoCreateMissingPool) {
    console.warn(
      `[meteora] AUTO_CREATE_MISSING_POOL=false — skipping pool creation for ${params.tokenMint.toBase58()}`
    );
    return null;
  }

  const binStep = params.initialBinStep ?? config.newPoolBinStep;
  const feeBps = params.baseFeeBps ?? config.newPoolFeeBps;
  const tokenMintStr = params.tokenMint.toBase58();

  // Resolve initial raw pricePerLamport (SOL lamports per 1 raw token unit)
  let pricePerLamport = params.pricePerLamport;
  if (!pricePerLamport || !Number.isFinite(pricePerLamport) || pricePerLamport <= 0) {
    if (!config.dryRun) {
      const curve = await fetchPumpBondingCurveState(connection, params.tokenMint);
      if (curve.exists && curve.virtualTokenReserves > 0n && curve.virtualSolReserves > 0n) {
        pricePerLamport = Number(curve.virtualSolReserves) / Number(curve.virtualTokenReserves);
      }
    }
  }

  if (!pricePerLamport || !Number.isFinite(pricePerLamport) || pricePerLamport <= 0) {
    throw new Error(
      `Cannot create Meteora DLMM pool for ${tokenMintStr}: unable to determine initial pricePerLamport`
    );
  }

  const activeId = DLMM.getBinIdFromPrice(pricePerLamport, binStep, true);

  if (config.dryRun) {
    const simPool = Keypair.generate().publicKey.toBase58();
    const simSig = `DRYRUN_CREATE_POOL_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[meteora][DRY_RUN] Created permissionless DLMM pool ${simPool} for ${tokenMintStr} (binStep=${binStep}, feeBps=${feeBps}, activeId=${activeId})`
    );
    return {
      address: simPool,
      name: `${tokenMintStr.slice(0, 4)}-SOL`,
      mintX: tokenMintStr,
      mintY: WSOL_MINT_STR,
      binStep,
      baseFeePercentage: feeBps / 100,
      liquidityUsd: 0,
      volume24hUsd: 0,
      isTokenX: true,
      wasNewlyCreated: true,
      createSignature: simSig,
    };
  }

  // Idempotency check: if customizable permissionless LbPair already exists on-chain, reuse it!
  const existingOnChain = await findOnChainCustomizablePool(connection, tokenMintStr);
  if (existingOnChain) {
    console.log(
      `[meteora] Found existing on-chain customizable DLMM pool ${existingOnChain.address} for ${tokenMintStr}`
    );
    return existingOnChain;
  }

  const program = createProgram(connection);
  const [lbPairPubkey] = deriveCustomizablePermissionlessLbPair(
    params.tokenMint,
    WSOL_MINT,
    program.programId
  );

  console.log(
    `[meteora] Deploying brand-new Meteora DLMM pool ${lbPairPubkey.toBase58()} for ${tokenMintStr} (binStep=${binStep}, feeBps=${feeBps}, activeId=${activeId}, pricePerLamport=${pricePerLamport})`
  );

  const tx = await DLMM.createCustomizablePermissionlessLbPair2(
    connection,
    new BN(binStep),
    params.tokenMint,
    WSOL_MINT,
    new BN(activeId),
    new BN(feeBps),
    ActivationType.Timestamp,
    false,
    params.payer.publicKey
  );

  prependComputeBudget(tx, config);
  const createSig = await sendAndConfirmTransaction(connection, tx, [params.payer], {
    commitment: "confirmed",
    maxRetries: 3,
  });

  console.log(
    `[meteora] Created new DLMM pool ${lbPairPubkey.toBase58()} on-chain | tx: ${createSig}`
  );

  return {
    address: lbPairPubkey.toBase58(),
    name: `${tokenMintStr.slice(0, 4)}-SOL`,
    mintX: tokenMintStr,
    mintY: WSOL_MINT_STR,
    binStep,
    baseFeePercentage: feeBps / 100,
    liquidityUsd: 0,
    volume24hUsd: 0,
    isTokenX: true,
    wasNewlyCreated: true,
    createSignature: createSig,
  };
}

function prependComputeBudget(tx: Transaction, config: AppConfig): Transaction {
  const hasComputeBudget = tx.instructions.some((ix) =>
    ix.programId.equals(ComputeBudgetProgram.programId)
  );
  if (!hasComputeBudget) {
    const ixs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: config.computeUnitLimit }),
      ...(config.priorityFeeMicroLamports > 0
        ? [
            ComputeBudgetProgram.setComputeUnitPrice({
              microLamports: config.priorityFeeMicroLamports,
            }),
          ]
        : []),
      ...tx.instructions,
    ];
    tx.instructions = ixs;
  }
  return tx;
}

export async function loadDlmmPool(
  connection: Connection,
  poolAddress: string | PublicKey
): Promise<DLMM> {
  const pubkey = typeof poolAddress === "string" ? new PublicKey(poolAddress) : poolAddress;
  return DLMM.create(connection, pubkey);
}

/**
 * Thrown when a vault was (or may have been) funded and the open did not complete.
 * Any funds in the vault were swept straight to the owner (`rescued`) or remain in the
 * owner-controlled vault. Callers MUST NOT retry the open or refund the working tokens / SOL leg
 * again, otherwise the keeper float would pay out twice (red-team 2026-12-03, finding #3).
 */
export class VaultFundsReleasedError extends Error {
  constructor(
    message: string,
    public readonly vaultPda: string,
    public readonly rescued: boolean
  ) {
    super(message);
    this.name = "VaultFundsReleasedError";
  }
}

/**
 * Lamports per 1 raw token unit implied by the pool's active bin.
 * DLMM bin price is Y-per-X in raw units: TOKEN/WSOL => lamports per raw token;
 * inverted WSOL/TOKEN => raw tokens per lamport.
 */
export function poolLamportsPerRawToken(activeBinPrice: string | number, isTokenX: boolean): number {
  const p = Number(activeBinPrice);
  if (!Number.isFinite(p) || p <= 0) return NaN;
  return isTokenX ? p : 1 / p;
}

export function priceDeviationBps(poolPrice: number, marketPrice: number): number {
  if (!(poolPrice > 0) || !(marketPrice > 0)) return Number.POSITIVE_INFINITY;
  return Math.abs(poolPrice - marketPrice) / marketPrice * 10_000;
}

/**
 * Refuses to LP into a pool whose active price is far from the Jupiter market price
 * (attacker-created or manipulated pools; red-team 2026-12-03, finding #4).
 */
export function assertPoolPriceSane(params: {
  poolAddress: string;
  activeBinPrice: string | number;
  isTokenX: boolean;
  marketLamportsPerRaw: number;
  maxDeviationBps: number;
}): void {
  const poolPrice = poolLamportsPerRawToken(params.activeBinPrice, params.isTokenX);
  const dev = priceDeviationBps(poolPrice, params.marketLamportsPerRaw);
  if (!(dev <= params.maxDeviationBps)) {
    throw new Error(
      `Pool ${params.poolAddress} price ${poolPrice} lamports/raw deviates ${
        Number.isFinite(dev) ? dev.toFixed(0) : "inf"
      } bps from market ${params.marketLamportsPerRaw} (max ${params.maxDeviationBps} bps) — refusing to LP`
    );
  }
}

export async function checkPoolPriceAgainstMarket(
  connection: Connection,
  params: { poolAddress: string; marketLamportsPerRaw: number; maxDeviationBps: number }
): Promise<void> {
  const dlmmPool = await loadDlmmPool(connection, params.poolAddress);
  const activeBin = await dlmmPool.getActiveBin();
  const isTokenX = !dlmmPool.tokenX.publicKey.equals(WSOL_MINT);
  assertPoolPriceSane({
    poolAddress: params.poolAddress,
    activeBinPrice: activeBin.price,
    isTokenX,
    marketLamportsPerRaw: params.marketLamportsPerRaw,
    maxDeviationBps: params.maxDeviationBps,
  });
}

/**
 * Opens an isolated Meteora DLMM PositionV2 (`positionKeypair`) and deposits
 * token + WSOL liquidity using `initializePositionAndAddLiquidityByStrategy`.
 */
export async function openMeteoraPosition(
  connection: Connection,
  config: AppConfig,
  params: {
    poolAddress: string;
    strategy: StrategySpec;
    tokenAmountRaw: bigint;
    solAmountLamports: bigint;
    isTokenX: boolean;
    ownerWallet?: PublicKey;
    tokenMint?: PublicKey;
    tokenDecimals?: number;
    tokenProgramId?: PublicKey;
    /** Jupiter market price (lamports per raw token). When set, the pool price must be within config.poolPriceMaxDeviationBps. */
    marketLamportsPerRaw?: number;
  }
): Promise<OpenPositionResult> {
  const positionKeypair = Keypair.generate();
  const useVault = Boolean(
    config.useOnchainVault &&
      config.vaultProgramId &&
      params.ownerWallet &&
      params.tokenMint &&
      params.tokenProgramId
  );

  if (config.dryRun) {
    const simulatedActiveBin = 1000;
    const range = computeStrategyBinRange({
      strategy: params.strategy,
      activeBinId: simulatedActiveBin,
      binStep: 100,
      isTokenX: params.isTokenX,
    });
    const simSig = `DRYRUN_OPEN_LP_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const vaultPda =
      useVault && params.ownerWallet
        ? derivePositionVaultPda(
            new PublicKey(config.vaultProgramId),
            params.ownerWallet,
            positionKeypair.publicKey
          )[0].toBase58()
        : undefined;
    console.log(
      `[meteora][DRY_RUN] Open ${params.strategy.name} position ${positionKeypair.publicKey.toBase58()} on pool ${params.poolAddress} bins [${range.minBinId}..${range.maxBinId}] (${range.binCount} bins)${vaultPda ? ` [vault=${vaultPda}]` : ""}`
    );
    return {
      positionPubkey: positionKeypair.publicKey,
      vaultPda,
      signature: simSig,
      lowerBinId: range.minBinId,
      upperBinId: range.maxBinId,
      activeBinId: simulatedActiveBin,
    };
  }

  const dlmmPool = await loadDlmmPool(connection, params.poolAddress);
  const activeBin = await dlmmPool.getActiveBin();
  const binStep = dlmmPool.lbPair.binStep;
  const isTokenX = !dlmmPool.tokenX.publicKey.equals(WSOL_MINT);

  if (params.marketLamportsPerRaw !== undefined) {
    assertPoolPriceSane({
      poolAddress: params.poolAddress,
      activeBinPrice: activeBin.price,
      isTokenX,
      marketLamportsPerRaw: params.marketLamportsPerRaw,
      maxDeviationBps: config.poolPriceMaxDeviationBps,
    });
  }

  const range = computeStrategyBinRange({
    strategy: params.strategy,
    activeBinId: activeBin.binId,
    binStep,
    isTokenX,
  });

  const totalXAmount = new BN(
    (isTokenX ? params.tokenAmountRaw : params.solAmountLamports).toString()
  );
  const totalYAmount = new BN(
    (isTokenX ? params.solAmountLamports : params.tokenAmountRaw).toString()
  );

  const strategyParams: StrategyParameters = {
    minBinId: range.minBinId,
    maxBinId: range.maxBinId,
    strategyType: range.strategyType,
    ...(range.singleSidedX !== undefined ? { singleSidedX: range.singleSidedX } : {}),
  };

  // Non-Custodial Pinocchio On-Chain Vault Path: PositionV2 owner is the immutable user-bound PDA!
  if (useVault && params.ownerWallet && params.tokenMint && params.tokenProgramId) {
    const vaultProgramId = new PublicKey(config.vaultProgramId);
    const [vaultPda] = derivePositionVaultPda(
      vaultProgramId,
      params.ownerWallet,
      positionKeypair.publicKey
    );

    const rawTx = await dlmmPool.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: positionKeypair.publicKey,
      totalXAmount,
      totalYAmount,
      strategy: strategyParams,
      user: vaultPda,
      slippage: config.slippageBps / 100,
    });

    const { setupInstructions, vaultCpiInstructions } = translateMeteoraInstructionsForVault({
      programId: vaultProgramId,
      keeper: params.strategy.publicKey,
      owner: params.ownerWallet,
      position: positionKeypair.publicKey,
      vaultPda,
      instructions: rawTx.instructions,
    });

    const keeperTokenAta = getAssociatedTokenAddressSync(
      params.tokenMint,
      params.strategy.publicKey,
      false,
      params.tokenProgramId
    );
    const vaultTokenAta = getAssociatedTokenAddressSync(
      params.tokenMint,
      vaultPda,
      true,
      params.tokenProgramId
    );

    // Tx 1: Initialize immutable PositionVault PDA + create/fund vault ATAs + any binArray init
    const prepTx = new Transaction();
    prepTx.add(
      buildInitPositionVaultIx({
        programId: vaultProgramId,
        payer: params.strategy.publicKey,
        owner: params.ownerWallet,
        position: positionKeypair.publicKey,
        lbPair: new PublicKey(params.poolAddress),
        tokenMint: params.tokenMint,
        strategy: params.strategy.name,
      })
    );
    prepTx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        params.strategy.publicKey,
        vaultTokenAta,
        vaultPda,
        params.tokenMint,
        params.tokenProgramId
      )
    );
    for (const ix of setupInstructions) {
      prepTx.add(ix);
    }
    if (params.tokenAmountRaw > 0n) {
      prepTx.add(
        createTransferCheckedInstruction(
          keeperTokenAta,
          params.tokenMint,
          vaultTokenAta,
          params.strategy.publicKey,
          params.tokenAmountRaw,
          params.tokenDecimals ?? 6,
          [],
          params.tokenProgramId
        )
      );
    }
    prependComputeBudget(prepTx, config);
    const ownerWallet = params.ownerWallet;
    const tokenMint = params.tokenMint;
    const tokenProgramId = params.tokenProgramId;
    // Sweeps whatever is ACTUALLY in the vault straight to the owner (never more), then reports.
    const rescueVault = async (reason: string): Promise<boolean> => {
      try {
        const ownerTokenAta = getAssociatedTokenAddressSync(
          tokenMint,
          ownerWallet,
          true,
          tokenProgramId
        );
        const vaultWsolAta = getAssociatedTokenAddressSync(
          WSOL_MINT,
          vaultPda,
          true,
          TOKEN_PROGRAM_ID
        );
        const rescueTx = new Transaction();
        if (params.tokenAmountRaw > 0n) {
          rescueTx.add(
            createAssociatedTokenAccountIdempotentInstruction(
              params.strategy.publicKey,
              ownerTokenAta,
              ownerWallet,
              tokenMint,
              tokenProgramId
            )
          );
          rescueTx.add(
            buildSweepTokenToOwnerIx({
              programId: vaultProgramId,
              caller: params.strategy.publicKey,
              owner: ownerWallet,
              position: positionKeypair.publicKey,
              vaultAta: vaultTokenAta,
              ownerAta: ownerTokenAta,
              tokenMint: tokenMint,
              tokenProgramId: tokenProgramId,
              amountRaw: 0n,
              decimals: params.tokenDecimals ?? 6,
            })
          );
        }
        rescueTx.add(
          buildCloseVaultTokenAccountIx({
            programId: vaultProgramId,
            caller: params.strategy.publicKey,
            owner: ownerWallet,
            position: positionKeypair.publicKey,
            vaultAta: vaultTokenAta,
            lamportDest: ownerWallet,
            tokenProgramId: tokenProgramId,
          })
        );
        if (await connection.getAccountInfo(vaultWsolAta, "confirmed")) {
          rescueTx.add(
            buildCloseVaultTokenAccountIx({
              programId: vaultProgramId,
              caller: params.strategy.publicKey,
              owner: ownerWallet,
              position: positionKeypair.publicKey,
              vaultAta: vaultWsolAta,
              lamportDest: ownerWallet,
              tokenProgramId: TOKEN_PROGRAM_ID,
            })
          );
        }
        prependComputeBudget(rescueTx, config);
        const rescueSig = await sendAndConfirmTransaction(
          connection,
          rescueTx,
          [params.strategy.keypair],
          { commitment: "confirmed", maxRetries: 2 }
        );
        console.warn(`[vault] ${reason} — rescued vault funds straight to ownerWallet (${rescueSig})`);
        return true;
      } catch (rescueErr) {
        console.error(
          `[vault] CRITICAL rescue sweep failed for vault ${vaultPda.toBase58()} (owner can withdraw directly):`,
          rescueErr instanceof Error ? rescueErr.message : String(rescueErr)
        );
        return false;
      }
    };

    let prepSig: string;
    try {
      prepSig = await sendAndConfirmTransaction(
        connection,
        prepTx,
        [params.strategy.keypair],
        { commitment: "confirmed", maxRetries: 3 }
      );
    } catch (prepErr) {
      // Tx 1 may have landed despite the error (e.g. confirmation timeout). If the vault exists it was funded:
      // never let the caller retry (that would fund a second vault from the keeper float).
      const vaultInfo = await connection.getAccountInfo(vaultPda, "confirmed").catch(() => null);
      if (vaultInfo) {
        const rescued = await rescueVault("Tx 1 reported failure but vault exists");
        throw new VaultFundsReleasedError(
          `Vault funding tx outcome uncertain: ${prepErr instanceof Error ? prepErr.message : String(prepErr)}`,
          vaultPda.toBase58(),
          rescued
        );
      }
      throw prepErr;
    }
    console.log(`[vault] Initialized & funded vault PDA ${vaultPda.toBase58()} | tx: ${prepSig}`);

    // Tx 2: Vault-PDA-signed Meteora initialize_position + add_liquidity_by_strategy2 + WSOL close
    const openTx = new Transaction();
    for (const ix of vaultCpiInstructions) {
      openTx.add(ix);
    }
    prependComputeBudget(openTx, config);
    let signature: string;
    try {
      signature = await sendAndConfirmTransaction(
        connection,
        openTx,
        [params.strategy.keypair, positionKeypair],
        { commitment: "confirmed", maxRetries: 3 }
      );
    } catch (openErr) {
      // Tx 2 may still have landed (confirmation timeout). If the position exists, treat as opened.
      const posInfo = await connection
        .getAccountInfo(positionKeypair.publicKey, "confirmed")
        .catch(() => null);
      if (posInfo) {
        console.warn(
          `[vault] Tx 2 reported failure but position ${positionKeypair.publicKey.toBase58()} exists — treating as opened`
        );
        return {
          positionPubkey: positionKeypair.publicKey,
          vaultPda: vaultPda.toBase58(),
          signature: "UNCONFIRMED_BUT_POSITION_EXISTS",
          lowerBinId: range.minBinId,
          upperBinId: range.maxBinId,
          activeBinId: activeBin.binId,
        };
      }
      const rescued = await rescueVault("Tx 2 failed");
      throw new VaultFundsReleasedError(
        `Vault open failed after funding: ${openErr instanceof Error ? openErr.message : String(openErr)}`,
        vaultPda.toBase58(),
        rescued
      );
    }
    console.log(
      `[vault] Opened non-custodial Meteora PositionV2 ${positionKeypair.publicKey.toBase58()} owned by PDA ${vaultPda.toBase58()} | tx: ${signature}`
    );

    return {
      positionPubkey: positionKeypair.publicKey,
      vaultPda: vaultPda.toBase58(),
      signature,
      lowerBinId: range.minBinId,
      upperBinId: range.maxBinId,
      activeBinId: activeBin.binId,
    };
  }

  const tx = await dlmmPool.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: positionKeypair.publicKey,
    totalXAmount,
    totalYAmount,
    strategy: strategyParams,
    user: params.strategy.publicKey,
    slippage: config.slippageBps / 100,
  });

  prependComputeBudget(tx, config);
  const signature = await sendAndConfirmTransaction(
    connection,
    tx,
    [params.strategy.keypair, positionKeypair],
    { commitment: "confirmed", maxRetries: 3 }
  );

  return {
    positionPubkey: positionKeypair.publicKey,
    signature,
    lowerBinId: range.minBinId,
    upperBinId: range.maxBinId,
    activeBinId: activeBin.binId,
  };
}

/**
 * Removes `bps` (1..10000) liquidity from an existing Meteora DLMM position.
 * When `shouldClaimAndClose` is `true`, accrued fees are claimed and the PositionV2
 * account is closed, recovering ~0.057 SOL of rent back to `ownerKeypair`.
 */
export async function removeMeteoraLiquidity(
  connection: Connection,
  config: AppConfig,
  params: {
    poolAddress: string;
    positionPubkey: string;
    ownerKeypair: Keypair;
    fromBinId: number;
    toBinId: number;
    bps: number;
    shouldClaimAndClose: boolean;
  }
): Promise<RemoveLiquidityResult> {
  const clampedBps = Math.max(1, Math.min(10_000, Math.floor(params.bps)));

  if (config.dryRun) {
    const simSig = `DRYRUN_REMOVE_LP_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[meteora][DRY_RUN] Remove ${clampedBps} bps from position ${params.positionPubkey} (close=${params.shouldClaimAndClose})`
    );
    return { signatures: [simSig] };
  }

  const dlmmPool = await loadDlmmPool(connection, params.poolAddress);
  const txs = await dlmmPool.removeLiquidity({
    user: params.ownerKeypair.publicKey,
    position: new PublicKey(params.positionPubkey),
    fromBinId: params.fromBinId,
    toBinId: params.toBinId,
    bps: new BN(clampedBps),
    shouldClaimAndClose: params.shouldClaimAndClose,
    skipUnwrapSOL: false,
  });

  const signatures: string[] = [];
  for (const tx of txs) {
    prependComputeBudget(tx, config);
    const sig = await sendAndConfirmTransaction(connection, tx, [params.ownerKeypair], {
      commitment: "confirmed",
      maxRetries: 3,
    });
    signatures.push(sig);
  }

  return { signatures };
}

/**
 * Claims accrued swap fees (and any LM rewards) from a Meteora DLMM position
 * WITHOUT removing principal liquidity — used by the `.99` Fee Harvest command!
 */
export async function claimMeteoraPositionFees(
  connection: Connection,
  config: AppConfig,
  params: {
    poolAddress: string;
    positionPubkey: string;
    ownerKeypair: Keypair;
  }
): Promise<ClaimFeesResult> {
  if (config.dryRun) {
    const simSig = `DRYRUN_CLAIM_FEES_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[meteora][DRY_RUN] Claim swap fees & rewards for position ${params.positionPubkey}`
    );
    return { signatures: [simSig] };
  }

  const dlmmPool = await loadDlmmPool(connection, params.poolAddress);
  const position: LbPosition = await dlmmPool.getPosition(new PublicKey(params.positionPubkey));

  // Prefer claimAllRewardsByPosition (claims swap fees + any LM rewards); handle 0-fee state cleanly
  let txs: Transaction[] = [];
  try {
    txs = await dlmmPool.claimAllRewardsByPosition({
      owner: params.ownerKeypair.publicKey,
      position,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes("no fee") || msg.toLowerCase().includes("no reward")) {
      console.log(`[meteora] Position ${params.positionPubkey} currently has 0 accrued fees/rewards`);
      return { signatures: [] };
    }
    throw err;
  }

  if (txs.length === 0) {
    try {
      txs = await dlmmPool.claimSwapFee({
        owner: params.ownerKeypair.publicKey,
        position,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("no fee")) {
        return { signatures: [] };
      }
      throw err;
    }
  }

  const signatures: string[] = [];
  for (const tx of txs) {
    prependComputeBudget(tx, config);
    const sig = await sendAndConfirmTransaction(connection, tx, [params.ownerKeypair], {
      commitment: "confirmed",
      maxRetries: 3,
    });
    signatures.push(sig);
  }

  return { signatures };
}

/**
 * Claims Meteora swap fees for a Pinocchio Vault-owned PositionV2, unwraps WSOL directly
 * inside the vault PDA, sweeps any token fees strictly to `ownerWallet`, and settles
 * pure SOL directly from `vaultPda -> ownerWallet` (minus <= 2% hardcoded fee to treasury).
 */
/**
 * Reads claimable fees straight from the on-chain Meteora position (cannot be inflated by
 * donations / self-transfers, unlike balance deltas; red-team 2026-12-03 finding #5).
 */
export async function getPositionPendingFees(
  connection: Connection,
  poolAddress: string,
  positionPubkey: string
): Promise<{ solLamports: bigint; tokenRaw: bigint }> {
  const dlmmPool = await loadDlmmPool(connection, poolAddress);
  const pos: LbPosition = await dlmmPool.getPosition(new PublicKey(positionPubkey));
  const isTokenX = !dlmmPool.tokenX.publicKey.equals(WSOL_MINT);
  const feeX = BigInt(pos.positionData.feeX.toString());
  const feeY = BigInt(pos.positionData.feeY.toString());
  return isTokenX ? { solLamports: feeY, tokenRaw: feeX } : { solLamports: feeX, tokenRaw: feeY };
}

/**
 * Current on-chain value of a position (SOL side + token side at the active-bin price), or null
 * if the position account no longer exists (closed outside the engine).
 */
export async function getPositionOnChainValue(
  connection: Connection,
  poolAddress: string,
  positionPubkey: string
): Promise<{ exists: boolean; valueLamports: bigint }> {
  const info = await connection.getAccountInfo(new PublicKey(positionPubkey), "confirmed");
  if (!info) return { exists: false, valueLamports: 0n };
  const dlmmPool = await loadDlmmPool(connection, poolAddress);
  const pos: LbPosition = await dlmmPool.getPosition(new PublicKey(positionPubkey));
  const activeBin = await dlmmPool.getActiveBin();
  const isTokenX = !dlmmPool.tokenX.publicKey.equals(WSOL_MINT);
  const totalX = Number(pos.positionData.totalXAmount || "0");
  const totalY = Number(pos.positionData.totalYAmount || "0");
  const lamportsPerRaw = poolLamportsPerRawToken(activeBin.price, isTokenX);
  const sol = isTokenX ? totalY : totalX;
  const tok = isTokenX ? totalX : totalY;
  const value = sol + (Number.isFinite(lamportsPerRaw) ? tok * lamportsPerRaw : 0);
  return { exists: true, valueLamports: BigInt(Math.max(0, Math.floor(value))) };
}

export async function claimVaultPositionFeesAndSettle(
  connection: Connection,
  config: AppConfig,
  params: {
    poolAddress: string;
    positionPubkey: string;
    keeperKeypair: Keypair;
    ownerWallet: PublicKey;
    tokenMint: PublicKey;
    tokenDecimals: number;
    tokenProgramId: PublicKey;
  }
): Promise<VaultSettlementResult> {
  const vaultProgramId = new PublicKey(config.vaultProgramId);
  const positionPk = new PublicKey(params.positionPubkey);
  const [vaultPda] = derivePositionVaultPda(vaultProgramId, params.ownerWallet, positionPk);
  const vaultTokenAta = getAssociatedTokenAddressSync(
    params.tokenMint,
    vaultPda,
    true,
    params.tokenProgramId
  );
  const vaultWsolAta = getAssociatedTokenAddressSync(WSOL_MINT, vaultPda, true, TOKEN_PROGRAM_ID);
  const ownerTokenAta = getAssociatedTokenAddressSync(
    params.tokenMint,
    params.ownerWallet,
    true,
    params.tokenProgramId
  );

  const dlmmPool = await loadDlmmPool(connection, params.poolAddress);
  const onChainPos: LbPosition = await dlmmPool.getPosition(positionPk);

  let rawTxs: Transaction[] = [];
  try {
    rawTxs = await dlmmPool.claimAllRewardsByPosition({ owner: vaultPda, position: onChainPos });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes("no fee") && !msg.toLowerCase().includes("no reward")) {
      throw err;
    }
  }
  if (rawTxs.length === 0) {
    try {
      rawTxs = await dlmmPool.claimSwapFee({ owner: vaultPda, position: onChainPos });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes("no fee")) {
        throw err;
      }
    }
  }

  const ownerSolBefore = BigInt(await connection.getBalance(params.ownerWallet, "confirmed"));
  const treasurySolBefore = BigInt(
    await connection.getBalance(config.protocolFeeWallet, "confirmed")
  );
  const signatures: string[] = [];

  for (const rawTx of rawTxs) {
    const { setupInstructions, vaultCpiInstructions } = translateMeteoraInstructionsForVault({
      programId: vaultProgramId,
      keeper: params.keeperKeypair.publicKey,
      owner: params.ownerWallet,
      position: positionPk,
      vaultPda,
      instructions: rawTx.instructions,
    });
    const combined = new Transaction();
    for (const ix of setupInstructions) combined.add(ix);
    for (const ix of vaultCpiInstructions) combined.add(ix);
    if (combined.instructions.length > 0) {
      prependComputeBudget(combined, config);
      const sig = await sendAndConfirmTransaction(connection, combined, [params.keeperKeypair], {
        commitment: "confirmed",
        maxRetries: 3,
      });
      signatures.push(sig);
    }
  }

  // Final atomic settlement: unwrap any residual vault WSOL -> sweep token fees to owner -> SettleSolToOwner
  const settleTx = new Transaction();
  const [wsolInfo, tokenInfo] = await Promise.all([
    connection.getAccountInfo(vaultWsolAta, "confirmed"),
    connection.getAccountInfo(vaultTokenAta, "confirmed"),
  ]);
  if (wsolInfo) {
    settleTx.add(
      buildCloseVaultTokenAccountIx({
        programId: vaultProgramId,
        caller: params.keeperKeypair.publicKey,
        owner: params.ownerWallet,
        position: positionPk,
        vaultAta: vaultWsolAta,
        lamportDest: vaultPda,
        tokenProgramId: TOKEN_PROGRAM_ID,
      })
    );
  }
  let tokensSweptRaw = 0n;
  if (tokenInfo) {
    try {
      const acc = await getAccount(connection, vaultTokenAta, "confirmed", params.tokenProgramId);
      tokensSweptRaw = acc.amount;
    } catch {
      tokensSweptRaw = 0n;
    }
    if (tokensSweptRaw > 0n) {
      settleTx.add(
        createAssociatedTokenAccountIdempotentInstruction(
          params.keeperKeypair.publicKey,
          ownerTokenAta,
          params.ownerWallet,
          params.tokenMint,
          params.tokenProgramId
        )
      );
      settleTx.add(
        buildSweepTokenToOwnerIx({
          programId: vaultProgramId,
          caller: params.keeperKeypair.publicKey,
          owner: params.ownerWallet,
          position: positionPk,
          vaultAta: vaultTokenAta,
          ownerAta: ownerTokenAta,
          tokenMint: params.tokenMint,
          tokenProgramId: params.tokenProgramId,
          amountRaw: 0n,
          decimals: params.tokenDecimals,
        })
      );
    }
  }
  settleTx.add(
    buildSettleSolToOwnerIx({
      programId: vaultProgramId,
      caller: params.keeperKeypair.publicKey,
      owner: params.ownerWallet,
      position: positionPk,
      treasury: config.protocolFeeWallet,
      closeVault: false,
    })
  );
  prependComputeBudget(settleTx, config);
  const settleSig = await sendAndConfirmTransaction(connection, settleTx, [params.keeperKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
  signatures.push(settleSig);

  const [ownerSolAfter, treasurySolAfter] = await Promise.all([
    connection.getBalance(params.ownerWallet, "confirmed"),
    connection.getBalance(config.protocolFeeWallet, "confirmed"),
  ]);

  return {
    signatures,
    ownerSolReceivedLamports:
      BigInt(ownerSolAfter) > ownerSolBefore ? BigInt(ownerSolAfter) - ownerSolBefore : 0n,
    treasuryFeeLamports:
      BigInt(treasurySolAfter) > treasurySolBefore
        ? BigInt(treasurySolAfter) - treasurySolBefore
        : 0n,
    tokensSweptRaw,
  };
}

/**
 * Closes a Pinocchio Vault-owned Meteora DLMM PositionV2 (`bps=10000`, `shouldClaimAndClose=true`),
 * unwraps all WSOL + Meteora ~0.057 SOL rent directly inside `vaultPda`, sweeps any remaining
 * tokens strictly to `ownerWallet`, reclaims empty vault ATA rent to `ownerWallet`, and settles
 * 100% of SOL + vault PDA rent strictly to `ownerWallet` (minus <= 2% hardcoded fee to treasury).
 */
export async function closeVaultPositionAndSettle(
  connection: Connection,
  config: AppConfig,
  params: {
    poolAddress: string;
    positionPubkey: string;
    keeperKeypair: Keypair;
    ownerWallet: PublicKey;
    tokenMint: PublicKey;
    tokenDecimals: number;
    tokenProgramId: PublicKey;
    fromBinId: number;
    toBinId: number;
  }
): Promise<VaultSettlementResult> {
  const vaultProgramId = new PublicKey(config.vaultProgramId);
  const positionPk = new PublicKey(params.positionPubkey);
  const [vaultPda] = derivePositionVaultPda(vaultProgramId, params.ownerWallet, positionPk);
  const vaultTokenAta = getAssociatedTokenAddressSync(
    params.tokenMint,
    vaultPda,
    true,
    params.tokenProgramId
  );
  const vaultWsolAta = getAssociatedTokenAddressSync(WSOL_MINT, vaultPda, true, TOKEN_PROGRAM_ID);
  const ownerTokenAta = getAssociatedTokenAddressSync(
    params.tokenMint,
    params.ownerWallet,
    true,
    params.tokenProgramId
  );

  const dlmmPool = await loadDlmmPool(connection, params.poolAddress);
  const rawTxs = await dlmmPool.removeLiquidity({
    user: vaultPda,
    position: positionPk,
    fromBinId: params.fromBinId,
    toBinId: params.toBinId,
    bps: new BN(10_000),
    shouldClaimAndClose: true,
    skipUnwrapSOL: false,
  });

  const ownerSolBefore = BigInt(await connection.getBalance(params.ownerWallet, "confirmed"));
  const treasurySolBefore = BigInt(
    await connection.getBalance(config.protocolFeeWallet, "confirmed")
  );
  const signatures: string[] = [];

  for (const rawTx of rawTxs) {
    const { setupInstructions, vaultCpiInstructions } = translateMeteoraInstructionsForVault({
      programId: vaultProgramId,
      keeper: params.keeperKeypair.publicKey,
      owner: params.ownerWallet,
      position: positionPk,
      vaultPda,
      instructions: rawTx.instructions,
    });

    // Split setup vs CPI cleanly if many instructions to stay well below 1232B legacy limit
    if (setupInstructions.length > 0 && setupInstructions.length + vaultCpiInstructions.length > 6) {
      const setupTx = new Transaction();
      for (const ix of setupInstructions) setupTx.add(ix);
      prependComputeBudget(setupTx, config);
      signatures.push(
        await sendAndConfirmTransaction(connection, setupTx, [params.keeperKeypair], {
          commitment: "confirmed",
          maxRetries: 3,
        })
      );
      const cpiTx = new Transaction();
      for (const ix of vaultCpiInstructions) cpiTx.add(ix);
      prependComputeBudget(cpiTx, config);
      signatures.push(
        await sendAndConfirmTransaction(connection, cpiTx, [params.keeperKeypair], {
          commitment: "confirmed",
          maxRetries: 3,
        })
      );
    } else {
      const combined = new Transaction();
      for (const ix of setupInstructions) combined.add(ix);
      for (const ix of vaultCpiInstructions) combined.add(ix);
      if (combined.instructions.length > 0) {
        prependComputeBudget(combined, config);
        signatures.push(
          await sendAndConfirmTransaction(connection, combined, [params.keeperKeypair], {
            commitment: "confirmed",
            maxRetries: 3,
          })
        );
      }
    }
  }

  // Final atomic settlement: unwrap any residual WSOL -> sweep tokens + close vault token ATA -> close vault PDA to owner!
  const settleTx = new Transaction();
  const [wsolInfo, tokenInfo] = await Promise.all([
    connection.getAccountInfo(vaultWsolAta, "confirmed"),
    connection.getAccountInfo(vaultTokenAta, "confirmed"),
  ]);

  if (wsolInfo) {
    settleTx.add(
      buildCloseVaultTokenAccountIx({
        programId: vaultProgramId,
        caller: params.keeperKeypair.publicKey,
        owner: params.ownerWallet,
        position: positionPk,
        vaultAta: vaultWsolAta,
        lamportDest: vaultPda,
        tokenProgramId: TOKEN_PROGRAM_ID,
      })
    );
  }

  let tokensSweptRaw = 0n;
  if (tokenInfo) {
    try {
      const acc = await getAccount(connection, vaultTokenAta, "confirmed", params.tokenProgramId);
      tokensSweptRaw = acc.amount;
    } catch {
      tokensSweptRaw = 0n;
    }
    if (tokensSweptRaw > 0n) {
      settleTx.add(
        createAssociatedTokenAccountIdempotentInstruction(
          params.keeperKeypair.publicKey,
          ownerTokenAta,
          params.ownerWallet,
          params.tokenMint,
          params.tokenProgramId
        )
      );
      settleTx.add(
        buildSweepTokenToOwnerIx({
          programId: vaultProgramId,
          caller: params.keeperKeypair.publicKey,
          owner: params.ownerWallet,
          position: positionPk,
          vaultAta: vaultTokenAta,
          ownerAta: ownerTokenAta,
          tokenMint: params.tokenMint,
          tokenProgramId: params.tokenProgramId,
          amountRaw: 0n,
          decimals: params.tokenDecimals,
        })
      );
    }
    settleTx.add(
      buildCloseVaultTokenAccountIx({
        programId: vaultProgramId,
        caller: params.keeperKeypair.publicKey,
        owner: params.ownerWallet,
        position: positionPk,
        vaultAta: vaultTokenAta,
        lamportDest: params.ownerWallet,
        tokenProgramId: params.tokenProgramId,
      })
    );
  }

  settleTx.add(
    buildSettleSolToOwnerIx({
      programId: vaultProgramId,
      caller: params.keeperKeypair.publicKey,
      owner: params.ownerWallet,
      position: positionPk,
      treasury: config.protocolFeeWallet,
      closeVault: true,
    })
  );

  prependComputeBudget(settleTx, config);
  const settleSig = await sendAndConfirmTransaction(connection, settleTx, [params.keeperKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
  signatures.push(settleSig);

  const [ownerSolAfter, treasurySolAfter] = await Promise.all([
    connection.getBalance(params.ownerWallet, "confirmed"),
    connection.getBalance(config.protocolFeeWallet, "confirmed"),
  ]);

  return {
    signatures,
    ownerSolReceivedLamports:
      BigInt(ownerSolAfter) > ownerSolBefore ? BigInt(ownerSolAfter) - ownerSolBefore : 0n,
    treasuryFeeLamports:
      BigInt(treasurySolAfter) > treasurySolBefore
        ? BigInt(treasurySolAfter) - treasurySolBefore
        : 0n,
    tokensSweptRaw,
  };
}

/**
 * Checks whether the pool's active bin has moved completely past the upside bound
 * of the position (meaning 100% of the underlying token has converted to WSOL + fees).
 */
export function isPositionFilledToSol(params: {
  activeBinId: number;
  lowerBinId: number;
  upperBinId: number;
  isTokenX: boolean;
}): boolean {
  if (params.isTokenX) {
    // Standard TOKEN/WSOL pool: price above upperBinId => 100% WSOL
    return params.activeBinId > params.upperBinId;
  }
  // Inverted WSOL/TOKEN pool: price below lowerBinId => 100% WSOL
  return params.activeBinId < params.lowerBinId;
}
