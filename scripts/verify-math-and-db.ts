import { strict as assert } from "assert";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  APPROX_METEORA_POSITION_RENT_LAMPORTS,
  METEORA_MAX_POSITION_V2_BINS,
  calculateEntryFeeAndRentLamports,
  calculateExitPayoutMath,
  loadConfig,
} from "../src/config";
import { ZapDatabase } from "../src/db/schema";
import { computeWithdrawalBps } from "../src/engine/exit";
import { isFeeHarvestCommand } from "../src/engine/router";
import { computeStrategyBinRange, isPositionFilledToSol } from "../src/services/meteora";
import {
  PUMP_BONDING_CURVE_DISCRIMINATOR,
  PUMP_INITIAL_REAL_TOKEN_RESERVES,
  parseBondingCurveAccountData,
} from "../src/services/pumpCurve";

function main(): void {
  console.log("=====================================================================");
  console.log("  Pump-Zap-LP Math & SQLite Verification");
  console.log("=====================================================================");

  const config = loadConfig({
    DRY_RUN: "true",
    ALLOW_EPHEMERAL_WALLETS: "true",
    SQLITE_DB_PATH: ":memory:",
  });

  // 1. Verify Meteora DLMM bin bounds (<= 69 bins for single PositionV2)
  for (const binStep of [20, 50, 80, 100, 200]) {
    for (const strategy of Object.values(config.strategies)) {
      const range = computeStrategyBinRange({
        strategy,
        activeBinId: 1000,
        binStep,
        isTokenX: true,
      });
      assert.ok(
        range.binCount <= METEORA_MAX_POSITION_V2_BINS,
        `${strategy.name} binStep=${binStep} exceeded 69 bins (${range.binCount})`
      );
    }
  }
  assert.equal(
    isPositionFilledToSol({ activeBinId: 1066, lowerBinId: 1001, upperBinId: 1065, isTokenX: true }),
    true
  );
  console.log("[PASS] Meteora DLMM bin math (BALANCED / UPONLY / TIGHT <= 69 bins)");

  // 2. Verify 0.5% deposit fee + 0.065 SOL upfront rent skim math
  const entryMath = calculateEntryFeeAndRentLamports({
    estimatedDepositLamports: BigInt(Math.round(0.3 * LAMPORTS_PER_SOL)),
    rentSkimLamports: config.rentSkimLamports,
    entryFeeBps: config.entryFeeBps,
  });
  assert.equal(config.entryFeeBps, 50);
  assert.equal(entryMath.entryFeeLamports, 1_500_000n); // 0.0015 SOL
  assert.equal(entryMath.totalUpfrontSolTargetLamports, 66_500_000n); // 0.0665 SOL
  console.log(
    `[PASS] 0.5% deposit fee math on 0.3 SOL: fee=${Number(entryMath.entryFeeLamports) / LAMPORTS_PER_SOL} SOL, totalUpfrontSwap=${Number(entryMath.totalUpfrontSolTargetLamports) / LAMPORTS_PER_SOL} SOL`
  );

  // 3. Verify 1% exit fee + PositionV2 rent refund toggle
  const exitWithRent = calculateExitPayoutMath({
    withdrawnSolLamports: BigInt(LAMPORTS_PER_SOL),
    recoveredRentLamports: BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS),
    isFullExit: true,
    refundPositionRentToUser: true,
    protocolFeeBps: config.protocolFeeBps,
  });
  assert.equal(exitWithRent.protocolFeeLamports, 10_570_000n);
  assert.equal(exitWithRent.netUserPayoutLamports, 1_046_430_000n);
  console.log("[PASS] 1% exit fee & PositionV2 rent refund math");

  // 4. Verify .99 fee harvest detection & partial/full withdrawal bps
  assert.equal(isFeeHarvestCommand(99n), true);
  assert.equal(isFeeHarvestCommand(599n), true);
  assert.equal(isFeeHarvestCommand(5000n), false);
  assert.deepEqual(computeWithdrawalBps(2500n, 10_000), {
    bps: 2500,
    isFullExit: false,
    newRemainingSupply: 7500,
  });
  assert.deepEqual(computeWithdrawalBps(7500n, 7500), {
    bps: 10_000,
    isFullExit: true,
    newRemainingSupply: 0,
  });
  console.log("[PASS] .99 fee harvest & multi-step partial withdrawal BPS");

  // 5. Verify Pump.fun bonding curve binary parser (95% guard)
  const buf = Buffer.alloc(49);
  PUMP_BONDING_CURVE_DISCRIMINATOR.copy(buf, 0);
  buf.writeBigUInt64LE(1_073_000_000_000_000n, 8);
  buf.writeBigUInt64LE(30_000_000_000n, 16);
  buf.writeBigUInt64LE((PUMP_INITIAL_REAL_TOKEN_RESERVES * 4n) / 100n, 24);
  buf.writeBigUInt64LE(81_500_000_000n, 32);
  buf.writeBigUInt64LE(1_000_000_000_000_000n, 40);
  buf.writeUInt8(0, 48);
  const curve = parseBondingCurveAccountData(buf, Keypair.generate().publicKey);
  assert.equal(curve.isUngraduatedPumpToken, true);
  assert.ok(curve.completionPct >= 95);
  console.log(`[PASS] Pump.fun curve parser (${curve.completionPct.toFixed(2)}% completion)`);

  // 6. Verify SQLite idempotency & position lifecycle
  const db = new ZapDatabase(":memory:");
  assert.equal(db.tryAcquireSignatureLock("VERIFY_SIG_1", "webhook"), true);
  assert.equal(db.tryAcquireSignatureLock("VERIFY_SIG_1", "rpc_poller"), false);

  const receiptMint = Keypair.generate().publicKey.toBase58();
  const pos = db.insertPosition({
    receipt_mint: receiptMint,
    position_pubkey: Keypair.generate().publicKey.toBase58(),
    pool_address: Keypair.generate().publicKey.toBase58(),
    strategy: "BALANCED",
    strategy_wallet: config.strategies.BALANCED.address,
    owner_wallet: Keypair.generate().publicKey.toBase58(),
    token_mint: Keypair.generate().publicKey.toBase58(),
    token_symbol: "TEST",
    token_name: "Test Coin",
    token_decimals: 6,
    token_program_id: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    is_token_x: true,
    lower_bin_id: 977,
    upper_bin_id: 1045,
    entry_active_bin_id: 1000,
    entry_token_amount: "1000000000",
    entry_sol_value: 0.3,
    initial_receipt_supply: 10_000,
    entry_signature: "VERIFY_SIG_1",
  });
  assert.equal(db.getPositionByReceiptMint(receiptMint)?.id, pos.id);
  db.updatePositionAfterPartialExit(receiptMint, 5000);
  assert.equal(db.getPositionByReceiptMint(receiptMint)?.remaining_receipt_supply, 5000);
  db.markPositionClosed(receiptMint, "CLOSED");
  assert.equal(db.getPositionByReceiptMint(receiptMint)?.status, "CLOSED");
  db.close();
  console.log("[PASS] SQLite idempotency locks & position lifecycle");

  console.log("=====================================================================");
  console.log("  ALL CHECKS PASSED");
  console.log("=====================================================================");
}

main();
