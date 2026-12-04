import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  APPROX_METEORA_POSITION_RENT_LAMPORTS,
  WSOL_MINT_STR,
  calculateExitPayoutMath,
  normalizeStrategyName,
  type AppConfig,
} from "../config";
import type { PayoutType, PositionRecord, PositionStatus, ZapDatabase } from "../db/schema";
import { executeJupiterSwap, getJupiterQuote } from "../services/jupiter";
import {
  claimMeteoraPositionFees,
  claimVaultPositionFeesAndSettle,
  closeVaultPositionAndSettle,
  getPositionPendingFees,
  removeMeteoraLiquidity,
} from "../services/meteora";
import { transferUnderlyingTokens } from "./entry";
import {
  accruePositionTimePoints,
  awardAutoTpBonusPoints,
  awardFeeHarvestPoints,
} from "./points";
import { schedulePointsSnapshotSync } from "./pointsSync";
import type { IncomingTransferEvent } from "./router";

export interface ExitContext {
  connection: Connection;
  config: AppConfig;
  db: ZapDatabase;
}

export interface ExitResult {
  status: "COMPLETED" | "SKIPPED" | "FAILED";
  payoutType?: PayoutType;
  payoutSignature?: string;
  bounceBackSignature?: string;
  netSolLamports?: bigint;
  protocolFeeLamports?: bigint;
  reason?: string;
}

export interface ReceivingWalletInfo {
  handle: string;
  keypair: Keypair;
  publicKey: PublicKey;
  address: string;
  isClaimOnly: boolean;
}

function resolveTokenProgramId(programIdStr: string): PublicKey {
  return programIdStr === TOKEN_2022_PROGRAM_ID.toBase58()
    ? TOKEN_2022_PROGRAM_ID
    : TOKEN_PROGRAM_ID;
}

async function getTokenBalanceRaw(
  connection: Connection,
  owner: PublicKey,
  mint: PublicKey,
  tokenProgramId: PublicKey
): Promise<bigint> {
  try {
    const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgramId);
    const acc = await getAccount(connection, ata, "confirmed", tokenProgramId);
    return acc.amount;
  } catch {
    return 0n;
  }
}

async function sendSolPayoutWithFee(
  connection: Connection,
  config: AppConfig,
  params: {
    fromKeypair: Keypair;
    recipientWallet: PublicKey;
    netUserLamports: bigint;
    protocolFeeLamports: bigint;
  }
): Promise<string> {
  if (config.dryRun) {
    const simSig = `DRYRUN_PAYOUT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[exit][DRY_RUN] Payout ${(Number(params.netUserLamports) / LAMPORTS_PER_SOL).toFixed(
        5
      )} SOL -> ${params.recipientWallet.toBase58()} (protocol fee: ${(
        Number(params.protocolFeeLamports) / LAMPORTS_PER_SOL
      ).toFixed(5)} SOL)`
    );
    return simSig;
  }

  const tx = new Transaction();
  if (config.priorityFeeMicroLamports > 0) {
    tx.add(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: config.priorityFeeMicroLamports,
      })
    );
  }

  if (params.netUserLamports > 0n) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: params.fromKeypair.publicKey,
        toPubkey: params.recipientWallet,
        lamports: params.netUserLamports,
      })
    );
  }

  if (
    params.protocolFeeLamports > 0n &&
    !config.protocolFeeWallet.equals(params.fromKeypair.publicKey)
  ) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: params.fromKeypair.publicKey,
        toPubkey: config.protocolFeeWallet,
        lamports: params.protocolFeeLamports,
      })
    );
  }

  if (tx.instructions.length === 0) {
    return "NOOP_ZERO_PAYOUT";
  }

  return sendAndConfirmTransaction(connection, tx, [params.fromKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

/**
 * Executes a Jupiter swap to SOL and returns the SOL ACTUALLY received by the signer
 * (min of quoted out and measured balance gain) instead of trusting the quote (finding #7).
 */
async function swapToSolMeasured(
  connection: Connection,
  config: AppConfig,
  params: { inputMint: string; amount: bigint; signer: Keypair }
): Promise<bigint> {
  const quote = await getJupiterQuote(config, {
    inputMint: params.inputMint,
    outputMint: WSOL_MINT_STR,
    amount: params.amount,
    slippageBps: config.slippageBps,
    swapMode: "ExactIn",
  });
  const before = config.dryRun
    ? 0n
    : BigInt(await connection.getBalance(params.signer.publicKey, "confirmed"));
  const res = await executeJupiterSwap(connection, config, {
    quote,
    signer: params.signer,
    wrapAndUnwrapSol: true,
  });
  if (config.dryRun) return res.outAmount;
  const after = BigInt(await connection.getBalance(params.signer.publicKey, "confirmed"));
  const gained = after > before ? after - before : 0n;
  return gained < res.outAmount ? gained : res.outAmount;
}

/** Lamports per raw token at the position's entry valuation (used to value token-side fees). */
function entryLamportsPerRaw(position: PositionRecord): number {
  const raw = Number(position.entry_token_amount || "0");
  if (!(raw > 0) || !(position.entry_sol_value > 0)) return 0;
  return (position.entry_sol_value * LAMPORTS_PER_SOL) / raw;
}

/**
 * Legacy helper retained for math verification compatibility.
 */
export function computeWithdrawalBps(
  rawAmountSent: bigint,
  remainingSupplyBeforeBurn: number
): { bps: number; isFullExit: boolean; newRemainingSupply: number } {
  const remaining = Math.max(1, remainingSupplyBeforeBurn);
  const sentNum = Number(rawAmountSent);
  if (sentNum >= remaining) {
    return { bps: 10_000, isFullExit: true, newRemainingSupply: 0 };
  }
  const bps = Math.max(1, Math.min(10_000, Math.floor((sentNum / remaining) * 10_000)));
  const newRemainingSupply = Math.max(0, remaining - sentNum);
  return {
    bps,
    isFullExit: newRemainingSupply === 0,
    newRemainingSupply,
  };
}

/**
 * Executes **Collect Fees Only** (Boomerang `50%` Send, `@claimlp` Send, or SOL claim trigger):
 * 1. Claims accrued Meteora swap fees & rewards WITHOUT closing or shrinking the LP position.
 * 2. Swaps any newly claimed token-side fees to SOL via Jupiter Swap v1 (strictly excluding the
 *    user's incoming bookmark tokens!).
 * 3. Deducts `PROTOCOL_FEE_BPS` (1%) on claimed SOL fees and sends net SOL fees to `senderWallet`.
 * 4. Immediately bounces `event.rawAmount` of `tokenMint` right back to `senderWallet` (or refunds
 *    native SOL trigger if triggered via SOL) so the user's Pump.fun bookmark resets back to 100%!
 */
export async function executeBookmarkFeeHarvest(
  ctx: ExitContext,
  event: IncomingTransferEvent,
  position: PositionRecord,
  receivingWallet: ReceivingWalletInfo
): Promise<ExitResult> {
  const { connection, config, db } = ctx;

  if (position.status !== "OPEN") {
    const reason = `Position ${position.position_pubkey} is already ${position.status}`;
    db.updateSignatureStatus(event.signature, "IGNORED", "FEE_HARVEST", reason);
    return { status: "SKIPPED", reason };
  }

  const positionStrategy = config.strategies[normalizeStrategyName(position.strategy)];
  const senderPubkey = new PublicKey(event.senderWallet);
  const tokenMintPubkey = new PublicKey(position.token_mint);
  const tokenProgramId = resolveTokenProgramId(position.token_program_id);
  const isSolTrigger = Boolean(event.isNativeSol);

  console.log(
    `[exit] Executing FEE HARVEST (${receivingWallet.handle}) for position ${
      position.position_pubkey
    } (sender=${event.senderWallet}, sentRaw=${event.rawAmount.toString()}, isSol=${isSolTrigger})`
  );

  const bounceTrigger = async (): Promise<string> =>
    isSolTrigger
      ? sendSolPayoutWithFee(connection, config, {
          fromKeypair: receivingWallet.keypair,
          recipientWallet: senderPubkey,
          netUserLamports: event.rawAmount,
          protocolFeeLamports: 0n,
        })
      : transferUnderlyingTokens(connection, config, {
          senderKeypair: receivingWallet.keypair,
          recipientWallet: senderPubkey,
          tokenMint: tokenMintPubkey,
          tokenProgramId,
          rawAmount: event.rawAmount,
          decimals: position.token_decimals,
          label: "BOOKMARK_BOUNCE",
        });

  try {
    // Anti-spam (finding #6): per-position cooldown and a minimum pending-fee value before we spend
    // several transactions on claim + settle. Inside the window we only bounce the bookmark back.
    const nowMs = Date.now();
    const inCooldown =
      config.feeHarvestCooldownMs > 0 &&
      (position.last_fee_harvest_at ?? 0) > 0 &&
      nowMs - (position.last_fee_harvest_at ?? 0) < config.feeHarvestCooldownMs;

    let pendingSolLamports = 0n;
    let pendingValueLamports = 0n;
    if (!config.dryRun && !inCooldown) {
      const pending = await getPositionPendingFees(
        connection,
        position.pool_address,
        position.position_pubkey
      );
      pendingSolLamports = pending.solLamports;
      pendingValueLamports =
        pending.solLamports +
        BigInt(Math.floor(Number(pending.tokenRaw) * entryLamportsPerRaw(position)));
    }

    if (!config.dryRun && (inCooldown || pendingValueLamports < config.feeHarvestMinLamports)) {
      const reason = inCooldown
        ? `Fee harvest cooldown active (${Math.ceil(
            (config.feeHarvestCooldownMs - (nowMs - (position.last_fee_harvest_at ?? 0))) / 1000
          )}s left) — bookmark bounced, no claim`
        : `Pending fees ${pendingValueLamports.toString()} lamports < minimum — bookmark bounced, no claim`;
      const bounceSig = await bounceTrigger();
      db.updateSignatureStatus(event.signature, "COMPLETED", "FEE_HARVEST", reason);
      return { status: "SKIPPED", bounceBackSignature: bounceSig, reason };
    }
    db.updateLastFeeHarvestAt(position.id, nowMs);

    // Non-Custodial Pinocchio On-Chain Vault path (when position is owned by a PositionVault PDA)
    if (position.vault_pda && !config.dryRun) {
      const vaultRes = await claimVaultPositionFeesAndSettle(connection, config, {
        poolAddress: position.pool_address,
        positionPubkey: position.position_pubkey,
        keeperKeypair: positionStrategy.keypair,
        ownerWallet: senderPubkey,
        tokenMint: tokenMintPubkey,
        tokenDecimals: position.token_decimals,
        tokenProgramId,
      });

      const bounceBackSig = await bounceTrigger();

      const settleSig = vaultRes.signatures[vaultRes.signatures.length - 1] ?? bounceBackSig;
      // Accounting from the on-chain pending fees read BEFORE the claim, never from wallet balance
      // deltas (an owner could self-transfer SOL during settlement to fake huge fees; finding #5).
      const grossLamports = pendingValueLamports;
      const vaultFeeLamports = (pendingSolLamports * BigInt(config.protocolFeeBps)) / 10_000n;
      const vaultNetLamports = pendingSolLamports - vaultFeeLamports;

      db.insertPayout({
        position_id: position.id,
        receipt_mint: position.receipt_mint,
        recipient_wallet: event.senderWallet,
        payout_type: "FEE_HARVEST",
        trigger_signature: event.signature,
        payout_signature: settleSig,
        receipt_burned_raw: 0,
        gross_sol_lamports: grossLamports,
        protocol_fee_lamports: vaultFeeLamports,
        rent_refunded_lamports: 0n,
        net_sol_lamports: vaultNetLamports,
        notes: `On-chain Vault Fee Harvest (${position.vault_pda}) | pendingSol=${pendingSolLamports.toString()} | tokensSwept=${vaultRes.tokensSweptRaw.toString()} | bounce=${bounceBackSig}`,
      });

      db.updateSignatureStatus(event.signature, "COMPLETED", "FEE_HARVEST");
      if (vaultRes.tokensSweptRaw > 0n) {
        const updatedBoomerang =
          BigInt(position.boomerang_raw_amount || "0") + vaultRes.tokensSweptRaw;
        db.updateBoomerangRawAmount(position.id, updatedBoomerang.toString());
      }
      awardFeeHarvestPoints(db, {
        position,
        grossFeesLamports: grossLamports,
        triggerSignature: event.signature,
        payoutSignature: settleSig,
        dailyCapBps: config.feePointsDailyCapBps,
      });
      schedulePointsSnapshotSync(db, config);

      return {
        status: "COMPLETED",
        payoutType: "FEE_HARVEST",
        payoutSignature: settleSig,
        bounceBackSignature: bounceBackSig,
        netSolLamports: vaultNetLamports,
        protocolFeeLamports: vaultFeeLamports,
      };
    }

    // Legacy direct-wallet path: Snapshot balances AFTER user's bookmark tokens landed, so `tokenAfter - tokenBefore`
    // ONLY measures newly claimed LP swap fees — NEVER the user's bookmark tokens!
    const solBefore = config.dryRun
      ? 0n
      : BigInt(await connection.getBalance(positionStrategy.publicKey, "confirmed"));
    const tokenBefore = config.dryRun
      ? 0n
      : await getTokenBalanceRaw(
          connection,
          positionStrategy.publicKey,
          tokenMintPubkey,
          tokenProgramId
        );

    await claimMeteoraPositionFees(connection, config, {
      poolAddress: position.pool_address,
      positionPubkey: position.position_pubkey,
      ownerKeypair: positionStrategy.keypair,
    });

    let claimedSolLamports: bigint;
    let claimedTokenRaw: bigint;

    if (config.dryRun) {
      claimedSolLamports = BigInt(Math.round(0.02 * LAMPORTS_PER_SOL));
      claimedTokenRaw = 0n;
    } else {
      const solAfter = BigInt(await connection.getBalance(positionStrategy.publicKey, "confirmed"));
      const tokenAfter = await getTokenBalanceRaw(
        connection,
        positionStrategy.publicKey,
        tokenMintPubkey,
        tokenProgramId
      );
      claimedSolLamports = solAfter > solBefore ? solAfter - solBefore : 0n;
      claimedTokenRaw = tokenAfter > tokenBefore ? tokenAfter - tokenBefore : 0n;
    }

    // Swap newly claimed token-side fees to SOL if configured
    if (claimedTokenRaw > 0n && config.swapClaimedTokenFeesToSol) {
      try {
        claimedSolLamports += await swapToSolMeasured(connection, config, {
          inputMint: position.token_mint,
          amount: claimedTokenRaw,
          signer: positionStrategy.keypair,
        });
      } catch (swapErr) {
        console.warn(
          `[exit] Claimed token fee swap skipped (likely dust):`,
          swapErr instanceof Error ? swapErr.message : String(swapErr)
        );
      }
    }

    const payoutMath = calculateExitPayoutMath({
      withdrawnSolLamports: claimedSolLamports,
      recoveredRentLamports: 0n,
      isFullExit: false,
      refundPositionRentToUser: false,
      protocolFeeBps: config.protocolFeeBps,
    });

    // Send claimed SOL fees (if any) from positionStrategy -> senderWallet
    const payoutSig = await sendSolPayoutWithFee(connection, config, {
      fromKeypair: positionStrategy.keypair,
      recipientWallet: senderPubkey,
      netUserLamports: payoutMath.netUserPayoutLamports,
      protocolFeeLamports: payoutMath.protocolFeeLamports,
    });

    // Bounce bookmark tokens (or native SOL trigger) right back so bookmark resets to 100%!
    const bounceBackSig = await bounceTrigger();

    db.insertPayout({
      position_id: position.id,
      receipt_mint: position.receipt_mint,
      recipient_wallet: event.senderWallet,
      payout_type: "FEE_HARVEST",
      trigger_signature: event.signature,
      payout_signature: payoutSig === "NOOP_ZERO_PAYOUT" ? bounceBackSig : payoutSig,
      receipt_burned_raw: 0,
      gross_sol_lamports: payoutMath.grossOutputLamports,
      protocol_fee_lamports: payoutMath.protocolFeeLamports,
      rent_refunded_lamports: 0n,
      net_sol_lamports: payoutMath.netUserPayoutLamports,
      notes: isSolTrigger
        ? `Fee harvest via SOL trigger (${receivingWallet.handle}) — trigger SOL refunded`
        : `Fee harvest via ${receivingWallet.handle} — bounced ${event.rawAmount.toString()} raw bookmark tokens back (${bounceBackSig})`,
    });

    db.updateSignatureStatus(event.signature, "COMPLETED", "FEE_HARVEST");

    awardFeeHarvestPoints(db, {
      position,
      grossFeesLamports: payoutMath.grossOutputLamports,
      triggerSignature: event.signature,
      payoutSignature: payoutSig === "NOOP_ZERO_PAYOUT" ? bounceBackSig : payoutSig,
      dailyCapBps: config.feePointsDailyCapBps,
    });
    schedulePointsSnapshotSync(db, config);

    return {
      status: "COMPLETED",
      payoutType: "FEE_HARVEST",
      payoutSignature: payoutSig,
      bounceBackSignature: bounceBackSig,
      netSolLamports: payoutMath.netUserPayoutLamports,
      protocolFeeLamports: payoutMath.protocolFeeLamports,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[exit] Fee harvest failed for ${position.position_pubkey}: ${errMsg}`);
    db.updateSignatureStatus(event.signature, "FAILED", "FEE_HARVEST", errMsg);
    return { status: "FAILED", reason: errMsg };
  }
}

/**
 * Executes a **100% Full Exit** triggered by:
 * - Boomerang `Max` send (`85%`–`110%` of `boomerang_raw_amount` in price-invariant raw units), OR
 * - Native SOL escape hatch (`0.0005`–`0.01 SOL` sent to a strategy wallet).
 *
 * Closes Meteora `PositionV2` (`bps: 10000`, `shouldClaimAndClose: true`), bundles withdrawn LP
 * tokens + any returned bookmark tokens into ONE Jupiter swap to pure SOL, applies
 * `calculateExitPayoutMath` (`REFUND_POSITION_RENT_TO_USER` + 1% protocol fee), refunds any
 * native SOL escape-hatch trigger fee-free, and sends pure SOL to `senderWallet`.
 */
export async function executeBookmarkFullExit(
  ctx: ExitContext,
  event: IncomingTransferEvent,
  position: PositionRecord,
  receivingWallet: ReceivingWalletInfo,
  options?: { extraRefundSolLamports?: bigint; notePrefix?: string }
): Promise<ExitResult> {
  const { connection, config, db } = ctx;

  if (position.status !== "OPEN") {
    const reason = `Position ${position.position_pubkey} is already ${position.status}`;
    db.updateSignatureStatus(event.signature, "IGNORED", "EXIT", reason);
    return { status: "SKIPPED", reason };
  }

  const positionStrategy = config.strategies[normalizeStrategyName(position.strategy)];
  const senderPubkey = new PublicKey(event.senderWallet);
  const tokenMintPubkey = new PublicKey(position.token_mint);
  const tokenProgramId = resolveTokenProgramId(position.token_program_id);
  const isSolTrigger = Boolean(event.isNativeSol);
  const returnedBookmarkRaw = isSolTrigger ? 0n : event.rawAmount;
  const extraRefundSolLamports = options?.extraRefundSolLamports ?? 0n;

  console.log(
    `[exit] Executing 100% FULL EXIT for position ${position.position_pubkey} (sender=${
      event.senderWallet
    }, via=${receivingWallet.handle}, isSolEscape=${isSolTrigger}, returnedBookmarkRaw=${returnedBookmarkRaw.toString()})`
  );

  try {
    // Non-Custodial Pinocchio On-Chain Vault path: closes PositionV2 & settles SOL + tokens + rent strictly to ownerWallet!
    if (position.vault_pda && !config.dryRun) {
      const vaultRes = await closeVaultPositionAndSettle(connection, config, {
        poolAddress: position.pool_address,
        positionPubkey: position.position_pubkey,
        keeperKeypair: positionStrategy.keypair,
        ownerWallet: senderPubkey,
        tokenMint: tokenMintPubkey,
        tokenDecimals: position.token_decimals,
        tokenProgramId,
        fromBinId: position.lower_bin_id,
        toBinId: position.upper_bin_id,
      });

      // Return any trigger bookmark tokens or native SOL escape trigger straight back to senderWallet
      if (returnedBookmarkRaw > 0n) {
        await transferUnderlyingTokens(connection, config, {
          senderKeypair: receivingWallet.keypair,
          recipientWallet: senderPubkey,
          tokenMint: tokenMintPubkey,
          tokenProgramId,
          rawAmount: returnedBookmarkRaw,
          decimals: position.token_decimals,
          label: "BOOKMARK_RETURN",
        });
      }
      if (extraRefundSolLamports > 0n) {
        await sendSolPayoutWithFee(connection, config, {
          fromKeypair: receivingWallet.keypair,
          recipientWallet: senderPubkey,
          netUserLamports: extraRefundSolLamports,
          protocolFeeLamports: 0n,
        });
      }

      const settleSig = vaultRes.signatures[vaultRes.signatures.length - 1] ?? event.signature;
      const grossLamports =
        vaultRes.ownerSolReceivedLamports + vaultRes.treasuryFeeLamports + extraRefundSolLamports;

      db.markPositionClosed(position.receipt_mint, "CLOSED");
      db.insertPayout({
        position_id: position.id,
        receipt_mint: position.receipt_mint,
        recipient_wallet: event.senderWallet,
        payout_type: "FULL_EXIT",
        trigger_signature: event.signature,
        payout_signature: settleSig,
        receipt_burned_raw: 0,
        gross_sol_lamports: grossLamports,
        protocol_fee_lamports: vaultRes.treasuryFeeLamports,
        rent_refunded_lamports: BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS),
        net_sol_lamports: vaultRes.ownerSolReceivedLamports + extraRefundSolLamports,
        notes: `${options?.notePrefix ?? "On-chain Vault Full Exit"} (${position.vault_pda}, tokensSwept=${vaultRes.tokensSweptRaw.toString()})`,
      });
      db.updateSignatureStatus(event.signature, "COMPLETED", "EXIT");
      accruePositionTimePoints(db, position, {
        isFinalSettlement: true,
        txSignature: settleSig,
        // Final time points on what was actually paid out, not entry value.
        currentSolValue: Number(vaultRes.ownerSolReceivedLamports + extraRefundSolLamports) / 1e9,
      });
      schedulePointsSnapshotSync(db, config);

      return {
        status: "COMPLETED",
        payoutType: "FULL_EXIT",
        payoutSignature: settleSig,
        netSolLamports: vaultRes.ownerSolReceivedLamports + extraRefundSolLamports,
        protocolFeeLamports: vaultRes.treasuryFeeLamports,
      };
    }

    // Legacy direct-wallet path: If bookmark tokens landed on a DIFFERENT strategy wallet than the position owner wallet,
    // consolidate them into positionStrategy FIRST so we do ONE single Jupiter swap to SOL!
    let consolidatedBookmarkRaw = 0n;
    if (returnedBookmarkRaw > 0n) {
      if (receivingWallet.address === positionStrategy.address) {
        consolidatedBookmarkRaw = returnedBookmarkRaw;
      } else {
        await transferUnderlyingTokens(connection, config, {
          senderKeypair: receivingWallet.keypair,
          recipientWallet: positionStrategy.publicKey,
          tokenMint: tokenMintPubkey,
          tokenProgramId,
          rawAmount: returnedBookmarkRaw,
          decimals: position.token_decimals,
          label: "CONSOLIDATE_BOOKMARK",
        });
        consolidatedBookmarkRaw = returnedBookmarkRaw;
      }
    }

    // Snapshot balances before removing liquidity
    const solBefore = config.dryRun
      ? 0n
      : BigInt(await connection.getBalance(positionStrategy.publicKey, "confirmed"));
    const tokenBefore = config.dryRun
      ? 0n
      : await getTokenBalanceRaw(
          connection,
          positionStrategy.publicKey,
          tokenMintPubkey,
          tokenProgramId
        );

    // Close 100% of Meteora DLMM PositionV2 (claims fees + recovers ~0.057 SOL rent)
    await removeMeteoraLiquidity(connection, config, {
      poolAddress: position.pool_address,
      positionPubkey: position.position_pubkey,
      ownerKeypair: positionStrategy.keypair,
      fromBinId: position.lower_bin_id,
      toBinId: position.upper_bin_id,
      bps: 10_000,
      shouldClaimAndClose: true,
    });

    let withdrawnSolTotalLamports: bigint;
    let withdrawnTokenRaw: bigint;

    if (config.dryRun) {
      const simulatedPrincipalSol = BigInt(Math.round(position.entry_sol_value * LAMPORTS_PER_SOL));
      const simulatedRent = BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS);
      withdrawnSolTotalLamports = simulatedPrincipalSol + simulatedRent;
      withdrawnTokenRaw = 0n;
    } else {
      const solAfter = BigInt(await connection.getBalance(positionStrategy.publicKey, "confirmed"));
      const tokenAfter = await getTokenBalanceRaw(
        connection,
        positionStrategy.publicKey,
        tokenMintPubkey,
        tokenProgramId
      );
      withdrawnSolTotalLamports = solAfter > solBefore ? solAfter - solBefore : 0n;
      withdrawnTokenRaw = tokenAfter > tokenBefore ? tokenAfter - tokenBefore : 0n;
    }

    // Separate recovered PositionV2 rent from LP SOL
    const recoveredRentLamports =
      withdrawnSolTotalLamports >= BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS)
        ? BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS)
        : withdrawnSolTotalLamports;
    let withdrawnLpSolLamports = withdrawnSolTotalLamports - recoveredRentLamports;

    // Bundle withdrawn LP tokens + returned bookmark tokens into ONE Jupiter swap to pure SOL!
    const totalTokensToSwap = withdrawnTokenRaw + consolidatedBookmarkRaw;
    if (totalTokensToSwap > 0n) {
      try {
        withdrawnLpSolLamports += await swapToSolMeasured(connection, config, {
          inputMint: position.token_mint,
          amount: totalTokensToSwap,
          signer: positionStrategy.keypair,
        });
      } catch (swapErr) {
        // If only tiny dust bookmark tokens existed and LP was already 100% SOL, don't abort exit
        if (withdrawnTokenRaw > 0n) {
          throw swapErr;
        }
        console.warn(
          `[exit] Bookmark dust swap skipped during full exit (LP was already 100% SOL):`,
          swapErr instanceof Error ? swapErr.message : String(swapErr)
        );
      }
    }

    // Apply 1% protocol fee + REFUND_POSITION_RENT_TO_USER policy
    const payoutMath = calculateExitPayoutMath({
      withdrawnSolLamports: withdrawnLpSolLamports,
      recoveredRentLamports,
      isFullExit: true,
      refundPositionRentToUser: config.refundPositionRentToUser,
      protocolFeeBps: config.protocolFeeBps,
    });

    // If native SOL escape hatch landed on a different wallet, refund trigger from receivingWallet;
    // otherwise bundle it right into the same SOL payout tx!
    const sameWalletForTrigger = receivingWallet.address === positionStrategy.address;
    const totalNetToSendFromPositionWallet =
      payoutMath.netUserPayoutLamports + (sameWalletForTrigger ? extraRefundSolLamports : 0n);

    const payoutSig = await sendSolPayoutWithFee(connection, config, {
      fromKeypair: positionStrategy.keypair,
      recipientWallet: senderPubkey,
      netUserLamports: totalNetToSendFromPositionWallet,
      protocolFeeLamports: payoutMath.protocolFeeLamports,
    });

    if (!sameWalletForTrigger && extraRefundSolLamports > 0n) {
      await sendSolPayoutWithFee(connection, config, {
        fromKeypair: receivingWallet.keypair,
        recipientWallet: senderPubkey,
        netUserLamports: extraRefundSolLamports,
        protocolFeeLamports: 0n,
      });
    }

    db.markPositionClosed(position.receipt_mint, "CLOSED");
    db.insertPayout({
      position_id: position.id,
      receipt_mint: position.receipt_mint,
      recipient_wallet: event.senderWallet,
      payout_type: "FULL_EXIT",
      trigger_signature: event.signature,
      payout_signature: payoutSig,
      receipt_burned_raw: 0,
      gross_sol_lamports: payoutMath.grossOutputLamports + extraRefundSolLamports,
      protocol_fee_lamports: payoutMath.protocolFeeLamports,
      rent_refunded_lamports: payoutMath.rentIncludedLamports,
      net_sol_lamports: payoutMath.netUserPayoutLamports + extraRefundSolLamports,
      notes: `${options?.notePrefix ?? "Boomerang Max Full Exit"} (rentRefunded=${
        config.refundPositionRentToUser
      }, swappedRaw=${totalTokensToSwap.toString()})`,
    });

    db.updateSignatureStatus(event.signature, "COMPLETED", "EXIT");

    accruePositionTimePoints(db, position, {
      isFinalSettlement: true,
      txSignature: payoutSig,
      // Final time points on what was actually paid out, not entry value.
      currentSolValue: Number(payoutMath.netUserPayoutLamports + extraRefundSolLamports) / 1e9,
    });
    schedulePointsSnapshotSync(db, config);

    return {
      status: "COMPLETED",
      payoutType: "FULL_EXIT",
      payoutSignature: payoutSig,
      netSolLamports: payoutMath.netUserPayoutLamports + extraRefundSolLamports,
      protocolFeeLamports: payoutMath.protocolFeeLamports,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[exit] Full exit failed for ${position.position_pubkey}: ${errMsg}`);
    db.updateSignatureStatus(event.signature, "FAILED", "EXIT", errMsg);
    return { status: "FAILED", reason: errMsg };
  }
}

/**
 * Executes a 100% automated position close triggered by `src/workers/monitor.ts`:
 * - Upper-Bin Auto-Take-Profit (`AUTO_CASHED_OUT` / `AUTO_TAKE_PROFIT`)
 * - 95% Pump.fun Bonding Curve Graduation Guard (`GRADUATION_EXITED` / `GRADUATION_GUARD`)
 * User keeps their tiny boomerang bookmark tokens as a free souvenir and receives 100% of LP SOL!
 */
export async function executeAutomatedExit(
  ctx: ExitContext,
  position: PositionRecord,
  trigger: {
    payoutType: "AUTO_TAKE_PROFIT" | "GRADUATION_GUARD";
    closeStatus: Extract<PositionStatus, "AUTO_CASHED_OUT" | "GRADUATION_EXITED">;
    reason: string;
  }
): Promise<ExitResult> {
  const { connection, config, db } = ctx;

  if (position.status !== "OPEN") {
    return { status: "SKIPPED", reason: `Position already ${position.status}` };
  }

  const positionStrategy = config.strategies[normalizeStrategyName(position.strategy)];
  const ownerPubkey = new PublicKey(position.owner_wallet);
  const tokenMintPubkey = new PublicKey(position.token_mint);
  const tokenProgramId = resolveTokenProgramId(position.token_program_id);

  console.log(
    `[exit] Executing ${trigger.payoutType} for position ${position.position_pubkey} (${trigger.reason})`
  );

  try {
    if (position.vault_pda && !config.dryRun) {
      const vaultRes = await closeVaultPositionAndSettle(connection, config, {
        poolAddress: position.pool_address,
        positionPubkey: position.position_pubkey,
        keeperKeypair: positionStrategy.keypair,
        ownerWallet: ownerPubkey,
        tokenMint: tokenMintPubkey,
        tokenDecimals: position.token_decimals,
        tokenProgramId,
        fromBinId: position.lower_bin_id,
        toBinId: position.upper_bin_id,
      });

      const settleSig = vaultRes.signatures[vaultRes.signatures.length - 1] ?? position.entry_signature;
      const grossLamports = vaultRes.ownerSolReceivedLamports + vaultRes.treasuryFeeLamports;

      db.markPositionClosed(position.receipt_mint, trigger.closeStatus);
      db.insertPayout({
        position_id: position.id,
        receipt_mint: position.receipt_mint,
        recipient_wallet: position.owner_wallet,
        payout_type: trigger.payoutType,
        payout_signature: settleSig,
        receipt_burned_raw: 0,
        gross_sol_lamports: grossLamports,
        protocol_fee_lamports: vaultRes.treasuryFeeLamports,
        rent_refunded_lamports: BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS),
        net_sol_lamports: vaultRes.ownerSolReceivedLamports,
        notes: `${trigger.reason} [vault=${position.vault_pda}, tokensSwept=${vaultRes.tokensSweptRaw.toString()}]`,
      });

      accruePositionTimePoints(db, position, {
        isFinalSettlement: true,
        txSignature: settleSig,
        // Final time points on what was actually paid out, not entry value.
        currentSolValue: Number(vaultRes.ownerSolReceivedLamports) / 1e9,
      });
      schedulePointsSnapshotSync(db, config);
      if (trigger.payoutType === "AUTO_TAKE_PROFIT") {
        awardAutoTpBonusPoints(db, position, settleSig);
      }

      return {
        status: "COMPLETED",
        payoutType: trigger.payoutType,
        payoutSignature: settleSig,
        netSolLamports: vaultRes.ownerSolReceivedLamports,
        protocolFeeLamports: vaultRes.treasuryFeeLamports,
      };
    }

    const solBefore = config.dryRun
      ? 0n
      : BigInt(await connection.getBalance(positionStrategy.publicKey, "confirmed"));
    const tokenBefore = config.dryRun
      ? 0n
      : await getTokenBalanceRaw(
          connection,
          positionStrategy.publicKey,
          tokenMintPubkey,
          tokenProgramId
        );

    await removeMeteoraLiquidity(connection, config, {
      poolAddress: position.pool_address,
      positionPubkey: position.position_pubkey,
      ownerKeypair: positionStrategy.keypair,
      fromBinId: position.lower_bin_id,
      toBinId: position.upper_bin_id,
      bps: 10_000,
      shouldClaimAndClose: true,
    });

    let withdrawnSolTotalLamports: bigint;
    let withdrawnTokenRaw: bigint;

    if (config.dryRun) {
      withdrawnSolTotalLamports =
        BigInt(Math.round(position.entry_sol_value * 1.25 * LAMPORTS_PER_SOL)) +
        BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS);
      withdrawnTokenRaw = 0n;
    } else {
      const solAfter = BigInt(await connection.getBalance(positionStrategy.publicKey, "confirmed"));
      const tokenAfter = await getTokenBalanceRaw(
        connection,
        positionStrategy.publicKey,
        tokenMintPubkey,
        tokenProgramId
      );
      withdrawnSolTotalLamports = solAfter > solBefore ? solAfter - solBefore : 0n;
      withdrawnTokenRaw = tokenAfter > tokenBefore ? tokenAfter - tokenBefore : 0n;
    }

    const recoveredRentLamports =
      withdrawnSolTotalLamports >= BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS)
        ? BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS)
        : withdrawnSolTotalLamports;
    let withdrawnLpSolLamports = withdrawnSolTotalLamports - recoveredRentLamports;

    if (withdrawnTokenRaw > 0n) {
      try {
        withdrawnLpSolLamports += await swapToSolMeasured(connection, config, {
          inputMint: position.token_mint,
          amount: withdrawnTokenRaw,
          signer: positionStrategy.keypair,
        });
      } catch (swapErr) {
        console.warn(
          `[exit] Residual token swap during ${trigger.payoutType} failed:`,
          swapErr instanceof Error ? swapErr.message : String(swapErr)
        );
      }
    }

    const payoutMath = calculateExitPayoutMath({
      withdrawnSolLamports: withdrawnLpSolLamports,
      recoveredRentLamports,
      isFullExit: true,
      refundPositionRentToUser: config.refundPositionRentToUser,
      protocolFeeBps: config.protocolFeeBps,
    });

    const payoutSig = await sendSolPayoutWithFee(connection, config, {
      fromKeypair: positionStrategy.keypair,
      recipientWallet: ownerPubkey,
      netUserLamports: payoutMath.netUserPayoutLamports,
      protocolFeeLamports: payoutMath.protocolFeeLamports,
    });

    db.markPositionClosed(position.receipt_mint, trigger.closeStatus);
    db.insertPayout({
      position_id: position.id,
      receipt_mint: position.receipt_mint,
      recipient_wallet: position.owner_wallet,
      payout_type: trigger.payoutType,
      payout_signature: payoutSig,
      receipt_burned_raw: 0,
      gross_sol_lamports: payoutMath.grossOutputLamports,
      protocol_fee_lamports: payoutMath.protocolFeeLamports,
      rent_refunded_lamports: payoutMath.rentIncludedLamports,
      net_sol_lamports: payoutMath.netUserPayoutLamports,
      notes: trigger.reason,
    });

    accruePositionTimePoints(db, position, {
      isFinalSettlement: true,
      txSignature: payoutSig,
      // Final time points on what was actually paid out, not entry value.
      currentSolValue: Number(payoutMath.netUserPayoutLamports) / 1e9,
    });
    schedulePointsSnapshotSync(db, config);
    if (trigger.payoutType === "AUTO_TAKE_PROFIT") {
      awardAutoTpBonusPoints(db, position, payoutSig);
    }

    return {
      status: "COMPLETED",
      payoutType: trigger.payoutType,
      payoutSignature: payoutSig,
      netSolLamports: payoutMath.netUserPayoutLamports,
      protocolFeeLamports: payoutMath.protocolFeeLamports,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[exit] Automated exit (${trigger.payoutType}) failed: ${errMsg}`);
    return { status: "FAILED", reason: errMsg };
  }
}
