import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { normalizeStrategyName, type StrategyName } from "../config";
import type { PointsEventType, PositionRecord, ZapDatabase } from "../db/schema";

export interface PointsTier {
  code: string;
  name: string;
  minPoints: number;
  perk: string;
}

export const POINTS_SEASON = {
  season: "SEASON 01 // GENESIS",
  genesisMultiplier: 2.0,
  entryPointsPerSol: 100,
  timeInRangePointsPerSolPerHour: 15,
  feeHarvestPointsPerSol: 1000,
  poolBirthBonusBase: 500,
  autoTpBonusBase: 250,
  minTimeAccrualWindowMs: 5 * 60 * 1000, // 5 minutes anti-wash window
  strategyMultipliers: {
    BALANCED: 1.0,
    UPONLY: 1.25,
    WICK: 1.5,
  } as Record<StrategyName, number>,
  tiers: [
    {
      code: "01",
      name: "SCOUT",
      minPoints: 0,
      perk: "Season 01 wallet tracked automatically",
    },
    {
      code: "02",
      name: "MAKER",
      minPoints: 1_000,
      perk: "Verified Season 01 Genesis LP",
    },
    {
      code: "03",
      name: "TRENCH MM",
      minPoints: 5_000,
      perk: "Priority higher-cap vault access",
    },
    {
      code: "04",
      name: "WHALE DESK",
      minPoints: 25_000,
      perk: "Fee rebate tier & custom strategy invites",
    },
    {
      code: "05",
      name: "GENESIS APEX",
      minPoints: 100_000,
      perk: "Top of the Season 01 leaderboard",
    },
  ] as PointsTier[],
};

export interface PointsCalcResult {
  basePoints: number;
  multiplier: number;
  totalPoints: number;
}

export function roundPoints(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.round(val * 100) / 100;
}

export function getStrategyMultiplier(strategy: string): number {
  const normalized = normalizeStrategyName(strategy);
  return POINTS_SEASON.strategyMultipliers[normalized] ?? 1.0;
}

export function getPointsTier(totalPoints: number): PointsTier {
  let matched = POINTS_SEASON.tiers[0]!;
  for (const tier of POINTS_SEASON.tiers) {
    if (totalPoints >= tier.minPoints) {
      matched = tier;
    }
  }
  return matched;
}

export function calculateEntryPoints(params: {
  entrySolValue: number;
  strategy: string;
}): PointsCalcResult {
  const sol = Math.max(0, params.entrySolValue);
  const stratMult = getStrategyMultiplier(params.strategy);
  const basePoints = roundPoints(sol * POINTS_SEASON.entryPointsPerSol);
  const multiplier = roundPoints(stratMult * POINTS_SEASON.genesisMultiplier);
  const totalPoints = roundPoints(basePoints * multiplier);
  return { basePoints, multiplier, totalPoints };
}

export function calculatePoolBirthPoints(): PointsCalcResult {
  const basePoints = POINTS_SEASON.poolBirthBonusBase;
  const multiplier = POINTS_SEASON.genesisMultiplier;
  return {
    basePoints,
    multiplier,
    totalPoints: roundPoints(basePoints * multiplier),
  };
}

export function calculateTimeInRangePoints(params: {
  entrySolValue: number;
  strategy: string;
  elapsedMs: number;
}): PointsCalcResult {
  const sol = Math.max(0, params.entrySolValue);
  const elapsedHours = Math.max(0, params.elapsedMs) / (60 * 60 * 1000);
  if (sol <= 0 || elapsedHours <= 0) {
    return { basePoints: 0, multiplier: 1, totalPoints: 0 };
  }
  const stratMult = getStrategyMultiplier(params.strategy);
  const basePoints = roundPoints(
    sol * elapsedHours * POINTS_SEASON.timeInRangePointsPerSolPerHour
  );
  const multiplier = roundPoints(stratMult * POINTS_SEASON.genesisMultiplier);
  const totalPoints = roundPoints(basePoints * multiplier);
  return { basePoints, multiplier, totalPoints };
}

export function calculateFeeHarvestPoints(params: {
  grossFeesLamports: bigint;
  strategy: string;
}): PointsCalcResult {
  const feeSol = Number(params.grossFeesLamports > 0n ? params.grossFeesLamports : 0n) / LAMPORTS_PER_SOL;
  if (feeSol <= 0) {
    return { basePoints: 0, multiplier: 1, totalPoints: 0 };
  }
  const stratMult = getStrategyMultiplier(params.strategy);
  const basePoints = roundPoints(feeSol * POINTS_SEASON.feeHarvestPointsPerSol);
  const multiplier = roundPoints(stratMult * POINTS_SEASON.genesisMultiplier);
  const totalPoints = roundPoints(basePoints * multiplier);
  return { basePoints, multiplier, totalPoints };
}

export function calculateAutoTpBonusPoints(): PointsCalcResult {
  const basePoints = POINTS_SEASON.autoTpBonusBase;
  const multiplier = POINTS_SEASON.genesisMultiplier;
  return {
    basePoints,
    multiplier,
    totalPoints: roundPoints(basePoints * multiplier),
  };
}

export function awardEntryPoints(
  db: ZapDatabase,
  position: PositionRecord,
  options?: { createdNewPool?: boolean }
): { entryPoints: number; poolBirthPoints: number } {
  const entryCalc = calculateEntryPoints({
    entrySolValue: position.entry_sol_value,
    strategy: position.strategy,
  });

  let entryAwarded = 0;
  if (entryCalc.totalPoints > 0) {
    const inserted = db.insertPointsEvent({
      idempotency_key: `entry:${position.entry_signature}:${position.id}`,
      wallet: position.owner_wallet,
      position_id: position.id,
      event_type: "ZAP_ENTRY",
      base_points: entryCalc.basePoints,
      multiplier: entryCalc.multiplier,
      total_points: entryCalc.totalPoints,
      sol_basis: position.entry_sol_value,
      strategy: position.strategy,
      tx_signature: position.entry_signature,
      notes: `Zap Entry ${position.entry_sol_value.toFixed(4)} SOL into ${position.strategy} ($${position.token_symbol})`,
    });
    if (inserted) entryAwarded = entryCalc.totalPoints;
  }

  let poolBirthAwarded = 0;
  if (options?.createdNewPool) {
    const birthCalc = calculatePoolBirthPoints();
    const inserted = db.insertPointsEvent({
      idempotency_key: `pool_birth:${position.pool_address}:${position.id}`,
      wallet: position.owner_wallet,
      position_id: position.id,
      event_type: "POOL_BIRTH",
      base_points: birthCalc.basePoints,
      multiplier: birthCalc.multiplier,
      total_points: birthCalc.totalPoints,
      sol_basis: position.entry_sol_value,
      strategy: position.strategy,
      tx_signature: position.open_tx_signature ?? position.entry_signature,
      notes: `Pool Pioneer bonus for birthing DLMM pool ${position.pool_address} ($${position.token_symbol})`,
    });
    if (inserted) poolBirthAwarded = birthCalc.totalPoints;
  }

  return { entryPoints: entryAwarded, poolBirthPoints: poolBirthAwarded };
}

/**
 * Accrues elapsed `TIME_IN_RANGE` points for a position since `last_points_accrued_at`.
 * When `isFinalSettlement` is false (periodic monitor tick), requires >= 5 minutes elapsed
 * to avoid noisy micro-rows. When `isFinalSettlement` is true (on close), settles any
 * elapsed time >= 1 minute cleanly.
 */
export function accruePositionTimePoints(
  db: ZapDatabase,
  position: PositionRecord,
  options?: {
    nowMs?: number;
    isFinalSettlement?: boolean;
    txSignature?: string | null;
    /** Current on-chain SOL value; points accrue on min(entry value, this). */
    currentSolValue?: number;
  }
): number {
  const nowMs = options?.nowMs ?? Date.now();
  const baselineMs = position.last_points_accrued_at || position.created_at;
  const elapsedMs = nowMs - baselineMs;
  const minWindow = options?.isFinalSettlement
    ? 60 * 1000 // settle >= 1 min on close
    : POINTS_SEASON.minTimeAccrualWindowMs;

  if (elapsedMs < minWindow) {
    return 0;
  }

  const solBasis =
    options?.currentSolValue !== undefined
      ? Math.max(0, Math.min(position.entry_sol_value, options.currentSolValue))
      : position.entry_sol_value;
  const calc = calculateTimeInRangePoints({
    entrySolValue: solBasis,
    strategy: position.strategy,
    elapsedMs,
  });

  if (calc.totalPoints <= 0) {
    return 0;
  }

  const hours = elapsedMs / (60 * 60 * 1000);
  const bucketKey = options?.isFinalSettlement
    ? `time_final:${position.id}:${baselineMs}`
    : `time_tick:${position.id}:${baselineMs}:${Math.floor(nowMs / 60_000)}`;

  const inserted = db.insertPointsEvent({
    idempotency_key: bucketKey,
    wallet: position.owner_wallet,
    position_id: position.id,
    event_type: "TIME_IN_RANGE",
    base_points: calc.basePoints,
    multiplier: calc.multiplier,
    total_points: calc.totalPoints,
    sol_basis: solBasis,
    strategy: position.strategy,
    tx_signature: options?.txSignature ?? null,
    notes: `${hours.toFixed(2)}h active LP in ${position.strategy} ($${position.token_symbol})`,
  });

  if (inserted) {
    db.updatePositionPointsAccruedAt(position.id, nowMs);
    return calc.totalPoints;
  }
  return 0;
}

/**
 * Caps the fee SOL that may earn points on one position: `dailyCapBps` of entry SOL value per
 * day open (min one day), minus what was already counted. Stops wash-traded-fee point farming.
 */
export function capFeePointsBasisLamports(
  db: ZapDatabase,
  position: PositionRecord,
  grossFeesLamports: bigint,
  dailyCapBps: number,
  nowMs = Date.now()
): bigint {
  if (grossFeesLamports <= 0n) return 0n;
  const days = Math.max(1, (nowMs - position.created_at) / (24 * 60 * 60 * 1000));
  const capSol = (position.entry_sol_value * dailyCapBps * days) / 10_000;
  const remainingSol = Math.max(0, capSol - db.getFeeHarvestPointsBasis(position.id));
  const remainingLamports = BigInt(Math.floor(remainingSol * LAMPORTS_PER_SOL));
  return grossFeesLamports < remainingLamports ? grossFeesLamports : remainingLamports;
}

export function awardFeeHarvestPoints(
  db: ZapDatabase,
  params: {
    position: PositionRecord;
    grossFeesLamports: bigint;
    triggerSignature?: string | null;
    payoutSignature?: string | null;
    /** When set, applies capFeePointsBasisLamports with this daily cap (bps of entry value). */
    dailyCapBps?: number;
  }
): number {
  const basisLamports =
    params.dailyCapBps !== undefined
      ? capFeePointsBasisLamports(db, params.position, params.grossFeesLamports, params.dailyCapBps)
      : params.grossFeesLamports;
  const calc = calculateFeeHarvestPoints({
    grossFeesLamports: basisLamports,
    strategy: params.position.strategy,
  });
  if (calc.totalPoints <= 0) return 0;

  const sigKey = params.triggerSignature ?? params.payoutSignature ?? `${Date.now()}`;
  const feeSol = Number(basisLamports) / LAMPORTS_PER_SOL;
  const inserted = db.insertPointsEvent({
    idempotency_key: `fee_harvest:${sigKey}:${params.position.id}`,
    wallet: params.position.owner_wallet,
    position_id: params.position.id,
    event_type: "FEE_HARVEST",
    base_points: calc.basePoints,
    multiplier: calc.multiplier,
    total_points: calc.totalPoints,
    sol_basis: feeSol,
    strategy: params.position.strategy,
    tx_signature: params.payoutSignature ?? params.triggerSignature ?? null,
    notes: `Harvested ${feeSol.toFixed(5)} SOL swap fees ($${params.position.token_symbol})`,
  });

  return inserted ? calc.totalPoints : 0;
}

export function awardAutoTpBonusPoints(
  db: ZapDatabase,
  position: PositionRecord,
  payoutSignature?: string | null
): number {
  const calc = calculateAutoTpBonusPoints();
  const inserted = db.insertPointsEvent({
    idempotency_key: `auto_tp:${position.id}`,
    wallet: position.owner_wallet,
    position_id: position.id,
    event_type: "AUTO_TP_BONUS",
    base_points: calc.basePoints,
    multiplier: calc.multiplier,
    total_points: calc.totalPoints,
    sol_basis: position.entry_sol_value,
    strategy: position.strategy,
    tx_signature: payoutSignature ?? null,
    notes: `Auto-Take-Profit 100% range fill ($${position.token_symbol})`,
  });
  return inserted ? calc.totalPoints : 0;
}

/**
 * Idempotently backfills Season 01 Zap Points for any historical positions & fee-harvest
 * payouts recorded before the points ledger was enabled. Safe to run on every boot.
 */
export function backfillHistoricalPoints(db: ZapDatabase): {
  eventsCreated: number;
} {
  let eventsCreated = 0;
  const positions = db.listPositions(500);

  for (const pos of positions) {
    // 1. Entry points
    const entryRes = awardEntryPoints(db, pos, { createdNewPool: false });
    if (entryRes.entryPoints > 0) eventsCreated++;

    // 2. Time in range for already-closed positions
    if (pos.status !== "OPEN" && pos.closed_at && pos.closed_at > pos.created_at) {
      const settled = accruePositionTimePoints(db, pos, {
        nowMs: pos.closed_at,
        isFinalSettlement: true,
        txSignature: pos.open_tx_signature,
      });
      if (settled > 0) eventsCreated++;
    }

    // 3. Auto-TP bonus if already auto-cashed out
    if (pos.status === "AUTO_CASHED_OUT") {
      const bonus = awardAutoTpBonusPoints(db, pos, pos.open_tx_signature);
      if (bonus > 0) eventsCreated++;
    }

    // 4. Historical fee-harvest payouts on this position
    const payouts = db.listPayoutsByReceiptMint(pos.receipt_mint);
    for (const p of payouts) {
      if (p.payout_type === "FEE_HARVEST") {
        const gross = BigInt(p.gross_sol_lamports || "0");
        const pts = awardFeeHarvestPoints(db, {
          position: pos,
          grossFeesLamports: gross,
          triggerSignature: p.trigger_signature ?? `payout-${p.id}`,
          payoutSignature: p.payout_signature,
        });
        if (pts > 0) eventsCreated++;
      }
    }
  }

  return { eventsCreated };
}

export type { PointsEventType };
