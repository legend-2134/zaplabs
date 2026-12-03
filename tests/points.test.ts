import { describe, expect, test } from "bun:test";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { ZapDatabase } from "../src/db/schema";
import {
  POINTS_SEASON,
  accruePositionTimePoints,
  awardAutoTpBonusPoints,
  awardEntryPoints,
  awardFeeHarvestPoints,
  backfillHistoricalPoints,
  calculateEntryPoints,
  calculateFeeHarvestPoints,
  calculateTimeInRangePoints,
  getPointsTier,
} from "../src/engine/points";

function createTestPosition(db: ZapDatabase, overrides?: Partial<Parameters<ZapDatabase["insertPosition"]>[0]>) {
  const posKey = Keypair.generate().publicKey.toBase58();
  return db.insertPosition({
    receipt_mint: posKey,
    position_pubkey: posKey,
    pool_address: Keypair.generate().publicKey.toBase58(),
    strategy: "BALANCED",
    strategy_wallet: Keypair.generate().publicKey.toBase58(),
    owner_wallet: Keypair.generate().publicKey.toBase58(),
    token_mint: Keypair.generate().publicKey.toBase58(),
    token_symbol: "TEST",
    token_name: "Test Coin",
    token_decimals: 6,
    token_program_id: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    is_token_x: true,
    lower_bin_id: -24,
    upper_bin_id: 44,
    entry_active_bin_id: 0,
    entry_token_amount: "1000000000",
    entry_sol_value: 2.0,
    boomerang_raw_amount: "8000000",
    initial_receipt_supply: 10_000,
    entry_signature: `sig-${Math.random().toString(36).slice(2)}`,
    open_tx_signature: `open-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  });
}

describe("Zap Points Season 01 Engine", () => {
  test("strategy multipliers and Genesis 2.0x boost calculate accurately", () => {
    const bal = calculateEntryPoints({ entrySolValue: 1.0, strategy: "BALANCED" });
    const up = calculateEntryPoints({ entrySolValue: 1.0, strategy: "UPONLY" });
    const wick = calculateEntryPoints({ entrySolValue: 1.0, strategy: "WICK" });

    expect(bal.basePoints).toBe(100);
    expect(bal.multiplier).toBe(2.0);
    expect(bal.totalPoints).toBe(200);

    expect(up.multiplier).toBe(2.5);
    expect(up.totalPoints).toBe(250);

    expect(wick.multiplier).toBe(3.0);
    expect(wick.totalPoints).toBe(300);
  });

  test("time-in-range and fee-harvest formulas scale cleanly", () => {
    const tir = calculateTimeInRangePoints({
      entrySolValue: 2.0,
      strategy: "WICK",
      elapsedMs: 4 * 60 * 60 * 1000, // 4 hours
    });
    // 2 SOL * 4h * 15 pts/SOL/h = 120 base * (1.5 * 2.0) = 360 pts
    expect(tir.basePoints).toBe(120);
    expect(tir.totalPoints).toBe(360);

    const fees = calculateFeeHarvestPoints({
      grossFeesLamports: BigInt(Math.round(0.05 * LAMPORTS_PER_SOL)),
      strategy: "UPONLY",
    });
    // 0.05 SOL * 1000 = 50 base * (1.25 * 2.0) = 125 pts
    expect(fees.basePoints).toBe(50);
    expect(fees.totalPoints).toBe(125);
  });

  test("entry + pool pioneer + time-in-range + fee harvest + auto-TP are strictly idempotent", () => {
    const db = new ZapDatabase(":memory:");
    const alice = Keypair.generate().publicKey.toBase58();
    const bob = Keypair.generate().publicKey.toBase58();

    const posA = createTestPosition(db, {
      owner_wallet: alice,
      strategy: "WICK",
      entry_sol_value: 2.0,
    });
    const posB = createTestPosition(db, {
      owner_wallet: bob,
      strategy: "BALANCED",
      entry_sol_value: 1.0,
    });

    // Entry + Pool Pioneer for Alice
    const first = awardEntryPoints(db, posA, { createdNewPool: true });
    expect(first.entryPoints).toBe(600); // 2 * 100 * 3.0
    expect(first.poolBirthPoints).toBe(1000); // 500 * 2.0

    // Re-running entry award is a no-op (idempotent)
    const dup = awardEntryPoints(db, posA, { createdNewPool: true });
    expect(dup.entryPoints).toBe(0);
    expect(dup.poolBirthPoints).toBe(0);

    // Anti-wash: 2 minutes elapsed should NOT accrue periodic monitor tick points
    const tooEarly = accruePositionTimePoints(db, posA, {
      nowMs: posA.created_at + 2 * 60 * 1000,
    });
    expect(tooEarly).toBe(0);

    // 1 hour elapsed accrues 2 * 1 * 15 * 3.0 = 90 pts
    const oneHour = accruePositionTimePoints(db, posA, {
      nowMs: posA.created_at + 60 * 60 * 1000,
    });
    expect(oneHour).toBe(90);

    // Reload position with updated last_points_accrued_at and settle after another 30 min on exit
    const refreshedA = db.getPositionById(posA.id)!;
    const finalHalfHour = accruePositionTimePoints(db, refreshedA, {
      nowMs: refreshedA.last_points_accrued_at + 30 * 60 * 1000,
      isFinalSettlement: true,
    });
    expect(finalHalfHour).toBe(45);

    // Fee harvest: 0.1 SOL gross fees on WICK => 100 base * 3.0 = 300 pts
    const feePts = awardFeeHarvestPoints(db, {
      position: posA,
      grossFeesLamports: BigInt(Math.round(0.1 * LAMPORTS_PER_SOL)),
      triggerSignature: "harvest-sig-1",
    });
    expect(feePts).toBe(300);
    expect(
      awardFeeHarvestPoints(db, {
        position: posA,
        grossFeesLamports: BigInt(Math.round(0.1 * LAMPORTS_PER_SOL)),
        triggerSignature: "harvest-sig-1",
      })
    ).toBe(0);

    // Auto-TP bonus: 250 * 2.0 = 500 pts
    expect(awardAutoTpBonusPoints(db, posA, "tp-sig")).toBe(500);
    expect(awardAutoTpBonusPoints(db, posA, "tp-sig")).toBe(0);

    // Bob entry: 1 * 100 * 2.0 = 200 pts
    awardEntryPoints(db, posB, { createdNewPool: false });

    const leaderboard = db.getPointsLeaderboard(10);
    expect(leaderboard.length).toBe(2);
    expect(leaderboard[0]!.wallet).toBe(alice);
    expect(leaderboard[0]!.total_points).toBe(2535); // 600 + 1000 + 90 + 45 + 300 + 500
    expect(leaderboard[1]!.wallet).toBe(bob);
    expect(leaderboard[1]!.total_points).toBe(200);

    const aliceSummary = db.getWalletPointsSummary(alice);
    expect(aliceSummary.rank).toBe(1);
    expect(getPointsTier(aliceSummary.total_points).name).toBe("MAKER");
    expect(getPointsTier(100_000).name).toBe("GENESIS APEX");
    expect(POINTS_SEASON.genesisMultiplier).toBe(2.0);

    // Backfill is also idempotent
    const bf = backfillHistoricalPoints(db);
    expect(bf.eventsCreated).toBe(0);

    db.close();
  });
});
