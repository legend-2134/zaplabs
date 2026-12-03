import {
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getExtensionTypes,
  getMint,
  createTransferCheckedInstruction,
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
  RECEIPT_TOTAL_SUPPLY_RAW,
  WSOL_MINT_STR,
  calculateBoomerangCarveOutRaw,
  calculateEntryFeeAndRentLamports,
  type AppConfig,
  type StrategySpec,
} from "../config";
import type { PositionRecord, ZapDatabase } from "../db/schema";
import { awardEntryPoints } from "./points";
import { schedulePointsSnapshotSync } from "./pointsSync";
import {
  executeJupiterSwap,
  fetchTokenMetadata,
  getJupiterQuote,
  getQuoteForTargetSolOut,
  getTokenSolValuation,
} from "../services/jupiter";
import {
  VaultFundsReleasedError,
  checkPoolPriceAgainstMarket,
  createPoolIfMissing,
  findBestDlmmPool,
  openMeteoraPosition,
} from "../services/meteora";
import type { IncomingTransferEvent } from "./router";

export interface EntryContext {
  connection: Connection;
  config: AppConfig;
  db: ZapDatabase;
}

export interface EntryResult {
  status: "OPENED" | "IGNORED_DUST" | "REFUNDED" | "REFUNDED_OVER_CAP" | "FAILED";
  position?: PositionRecord;
  entryFeeLamports?: bigint;
  boomerangRawAmount?: bigint;
  boomerangSignature?: string;
  refundSignature?: string;
  reason?: string;
}

function resolveTokenProgramId(programIdStr?: string): PublicKey {
  if (programIdStr === TOKEN_2022_PROGRAM_ID.toBase58()) {
    return TOKEN_2022_PROGRAM_ID;
  }
  return TOKEN_PROGRAM_ID;
}

async function readOnChainTokenBalance(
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

export async function transferUnderlyingTokens(
  connection: Connection,
  config: AppConfig,
  params: {
    senderKeypair: Keypair;
    recipientWallet: PublicKey;
    tokenMint: PublicKey;
    tokenProgramId: PublicKey;
    rawAmount: bigint;
    decimals: number;
    label?: string;
  }
): Promise<string> {
  if (params.rawAmount <= 0n) {
    return "NOOP_ZERO_TRANSFER";
  }

  if (config.dryRun) {
    const simSig = `DRYRUN_${params.label ?? "TOKEN_TX"}_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    console.log(
      `[token][DRY_RUN] Sent ${params.rawAmount.toString()} raw of ${params.tokenMint.toBase58()} -> ${params.recipientWallet.toBase58()} (${simSig})`
    );
    return simSig;
  }

  const sourceAta = getAssociatedTokenAddressSync(
    params.tokenMint,
    params.senderKeypair.publicKey,
    true,
    params.tokenProgramId
  );
  const destAta = getAssociatedTokenAddressSync(
    params.tokenMint,
    params.recipientWallet,
    true,
    params.tokenProgramId
  );

  const tx = new Transaction();
  if (config.priorityFeeMicroLamports > 0) {
    tx.add(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: config.priorityFeeMicroLamports,
      })
    );
  }
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(
      params.senderKeypair.publicKey,
      destAta,
      params.recipientWallet,
      params.tokenMint,
      params.tokenProgramId
    ),
    createTransferCheckedInstruction(
      sourceAta,
      params.tokenMint,
      destAta,
      params.senderKeypair.publicKey,
      params.rawAmount,
      params.decimals,
      [],
      params.tokenProgramId
    )
  );

  // On Boomerang bounce-back, pre-create @claimlp's ATA for this token (if configured) so users
  // with tiny SOL balances (~0.0015 SOL) never hit InsufficientFundsForRent when sending to @claimlp!
  if (params.label === "BOOMERANG" && config.claimWallet) {
    const claimAta = getAssociatedTokenAddressSync(
      params.tokenMint,
      config.claimWallet.publicKey,
      true,
      params.tokenProgramId
    );
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        params.senderKeypair.publicKey,
        claimAta,
        config.claimWallet.publicKey,
        params.tokenMint,
        params.tokenProgramId
      )
    );
  }

  return sendAndConfirmTransaction(connection, tx, [params.senderKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

async function refundTokensToSender(
  connection: Connection,
  config: AppConfig,
  params: {
    strategyKeypair: Keypair;
    recipientWallet: PublicKey;
    tokenMint: PublicKey;
    tokenProgramId: PublicKey;
    rawAmount: bigint;
    decimals: number;
    solLamportsToRefund?: bigint;
  }
): Promise<string> {
  if (config.dryRun) {
    const simSig = `DRYRUN_REFUND_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[entry][DRY_RUN] Refunded ${params.rawAmount.toString()} raw of ${params.tokenMint.toBase58()} (and ${
        params.solLamportsToRefund?.toString() ?? "0"
      } lamports) -> ${params.recipientWallet.toBase58()}`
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

  if (params.rawAmount > 0n) {
    const sourceAta = getAssociatedTokenAddressSync(
      params.tokenMint,
      params.strategyKeypair.publicKey,
      true,
      params.tokenProgramId
    );
    const destAta = getAssociatedTokenAddressSync(
      params.tokenMint,
      params.recipientWallet,
      true,
      params.tokenProgramId
    );
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        params.strategyKeypair.publicKey,
        destAta,
        params.recipientWallet,
        params.tokenMint,
        params.tokenProgramId
      ),
      createTransferCheckedInstruction(
        sourceAta,
        params.tokenMint,
        destAta,
        params.strategyKeypair.publicKey,
        params.rawAmount,
        params.decimals,
        [],
        params.tokenProgramId
      )
    );
  }

  if (params.solLamportsToRefund && params.solLamportsToRefund > 5_000n) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: params.strategyKeypair.publicKey,
        toPubkey: params.recipientWallet,
        lamports: params.solLamportsToRefund - 5_000n,
      })
    );
  }

  if (tx.instructions.length === 0) {
    return "NOOP_EMPTY_REFUND";
  }

  return sendAndConfirmTransaction(connection, tx, [params.strategyKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

async function forwardEntryFeeToTreasury(
  connection: Connection,
  config: AppConfig,
  params: {
    strategyKeypair: Keypair;
    entryFeeLamports: bigint;
  }
): Promise<string | null> {
  if (params.entryFeeLamports <= 0n) return null;

  if (config.protocolFeeWallet.equals(params.strategyKeypair.publicKey)) {
    return "RETAINED_IN_STRATEGY_WALLET";
  }

  if (config.dryRun) {
    const simSig = `DRYRUN_ENTRY_FEE_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[entry][DRY_RUN] Forwarded 0.5% deposit fee ${(
        Number(params.entryFeeLamports) / LAMPORTS_PER_SOL
      ).toFixed(5)} SOL -> ${config.protocolFeeWallet.toBase58()}`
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
  tx.add(
    SystemProgram.transfer({
      fromPubkey: params.strategyKeypair.publicKey,
      toPubkey: config.protocolFeeWallet,
      lamports: params.entryFeeLamports,
    })
  );

  return sendAndConfirmTransaction(connection, tx, [params.strategyKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  maxAttempts = 3,
  shouldRetry: (err: unknown) => boolean = () => true
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!shouldRetry(err)) {
        throw err;
      }
      console.warn(
        `[entry] ${label} attempt ${attempt}/${maxAttempts} failed:`,
        err instanceof Error ? err.message : String(err)
      );
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1_000 * attempt));
      }
    }
  }
  throw lastErr;
}

/** Token-2022 extensions that cannot claw back, freeze, tax or hook our transfers. */
const SAFE_TOKEN_2022_EXTENSIONS = new Set<ExtensionType>([
  ExtensionType.MetadataPointer,
  ExtensionType.TokenMetadata,
  ExtensionType.GroupPointer,
  ExtensionType.TokenGroup,
  ExtensionType.GroupMemberPointer,
  ExtensionType.TokenGroupMember,
  ExtensionType.MintCloseAuthority,
  ExtensionType.ImmutableOwner,
]);

/** Returns a reason string if the mint uses a dangerous Token-2022 extension, else null. */
export async function findUnsafeMintReason(
  connection: Connection,
  mint: PublicKey,
  tokenProgramId: PublicKey
): Promise<string | null> {
  if (!tokenProgramId.equals(TOKEN_2022_PROGRAM_ID)) return null;
  const info = await getMint(connection, mint, "confirmed", TOKEN_2022_PROGRAM_ID);
  const unsafe = getExtensionTypes(info.tlvData).filter((e) => !SAFE_TOKEN_2022_EXTENSIONS.has(e));
  if (unsafe.length === 0) return null;
  return `Token-2022 mint uses unsupported extensions: ${unsafe
    .map((e) => ExtensionType[e] ?? String(e))
    .join(", ")}`;
}

/**
 * Near-spot market price (lamports per raw token) from a small Jupiter quote, so the pool
 * sanity check is not skewed by the price impact of selling the whole deposit.
 */
async function getMarketLamportsPerRaw(
  config: AppConfig,
  mint: string,
  depositRaw: bigint,
  fallbackLamports: bigint
): Promise<number> {
  const probe = depositRaw / 20n > 0n ? depositRaw / 20n : depositRaw;
  try {
    const q = await getJupiterQuote(config, {
      inputMint: mint,
      outputMint: WSOL_MINT_STR,
      amount: probe,
      slippageBps: config.slippageBps,
      swapMode: "ExactIn",
    });
    const price = Number(q.outAmount) / Number(q.inAmount || probe);
    if (Number.isFinite(price) && price > 0) return price;
  } catch {
    // fall through
  }
  return Number(fallbackLamports) / Number(depositRaw);
}

async function tokenAccountExists(
  connection: Connection,
  owner: PublicKey,
  mint: PublicKey,
  tokenProgramId: PublicKey
): Promise<boolean> {
  const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgramId);
  return Boolean(await connection.getAccountInfo(ata, "confirmed").catch(() => null));
}

/**
 * Executes the Boomerang Bookmark Entry pipeline (zero custom Token-2022 receipt mints!):
 * 1. Verify deposit >= MIN_DEPOSIT_SOL (0.25 SOL) via Jupiter Swap v1 Quote API (ignore dust).
 * 2. Discover highest liquidity/volume TOKEN/WSOL Meteora DLMM pool (or invoke createPoolIfMissing).
 * 3. Carve out `BOOMERANG_CARVEOUT_SOL` (~0.008 SOL worth, capped at 4%) of `tokenMint` BEFORE swapping.
 * 4. Swap upfront `RENT_SKIM_SOL` (0.065 SOL) + `ENTRY_FEE_BPS` (0.5%) in a single Jupiter Swap v1 tx.
 * 5. Swap strategy SOL leg (BALANCED=20%, TIGHT=40%, UPONLY=0%) on the remaining working tokens.
 * 6. Open isolated Meteora DLMM PositionV2 (`initializePositionAndAddLiquidityByStrategy`).
 * 7. Immediately bounce `boomerangRawAmount` of `tokenMint` back to `senderWallet` so the memecoin
 *    stays pinned in Pump.fun mobile app with a live chart & working 50% / Max Send buttons!
 * 8. Persist `OPEN` position with `boomerang_raw_amount` in `bun:sqlite`.
 */
export async function executeEntry(
  ctx: EntryContext,
  event: IncomingTransferEvent,
  strategy: StrategySpec
): Promise<EntryResult> {
  const { connection, config, db } = ctx;
  const senderPubkey = new PublicKey(event.senderWallet);
  const tokenMintPubkey = new PublicKey(event.mint);
  const tokenProgramId = resolveTokenProgramId(event.tokenProgramId);

  console.log(
    `[entry] Processing deposit ${event.signature}: ${event.rawAmount.toString()} raw of ${event.mint} from ${event.senderWallet} -> ${strategy.handle} (${strategy.name})`
  );

  // 0. Refuse Token-2022 mints that can claw back, freeze, tax or hook transfers (never touch them).
  if (!config.dryRun) {
    let unsafeReason: string | null = null;
    try {
      unsafeReason = await findUnsafeMintReason(connection, tokenMintPubkey, tokenProgramId);
    } catch (err) {
      unsafeReason = `Mint inspection failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (unsafeReason) {
      console.warn(`[entry] Ignoring ${event.mint}: ${unsafeReason}`);
      db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", unsafeReason);
      return { status: "IGNORED_DUST", reason: unsafeReason };
    }
  }

  // 1. Validate deposit SOL value via Jupiter Swap v1 Quote API
  let valuation;
  try {
    valuation = await getTokenSolValuation(config, event.mint, event.rawAmount);
  } catch (err) {
    const reason = `Token valuation unavailable on Jupiter Swap v1: ${
      err instanceof Error ? err.message : String(err)
    }`;
    console.warn(`[entry] Ignoring unpriceable token ${event.mint}: ${reason}`);
    db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
    return { status: "IGNORED_DUST", reason };
  }

  if (valuation.estimatedLamports < config.minDepositLamports) {
    const reason = `Deposit worth ${valuation.estimatedSol.toFixed(4)} SOL < minimum ${config.minDepositSol} SOL`;
    // Refund real-but-too-small deposits (worth >= DUST_REFUND_MIN_SOL) instead of silently keeping them.
    // True dust is ignored so spam cannot make us pay a tx (or ATA rent) per transfer.
    if (
      config.dustRefundMinLamports > 0n &&
      valuation.estimatedLamports >= config.dustRefundMinLamports &&
      (config.dryRun ||
        (await tokenAccountExists(connection, senderPubkey, tokenMintPubkey, tokenProgramId)))
    ) {
      try {
        const refundSig = await refundTokensToSender(connection, config, {
          strategyKeypair: strategy.keypair,
          recipientWallet: senderPubkey,
          tokenMint: tokenMintPubkey,
          tokenProgramId,
          rawAmount: event.rawAmount,
          decimals: event.decimals,
        });
        db.insertPayout({
          recipient_wallet: event.senderWallet,
          payout_type: "REFUND",
          trigger_signature: event.signature,
          payout_signature: refundSig,
          gross_sol_lamports: 0n,
          protocol_fee_lamports: 0n,
          net_sol_lamports: 0n,
          notes: `Below-minimum deposit refunded: ${reason}`,
        });
        db.updateSignatureStatus(event.signature, "FAILED", "ENTRY", `Refunded: ${reason}`);
        return { status: "REFUNDED", refundSignature: refundSig, reason };
      } catch (refundErr) {
        console.warn(
          `[entry] Below-minimum refund failed for ${event.signature}:`,
          refundErr instanceof Error ? refundErr.message : String(refundErr)
        );
      }
    }
    console.log(`[entry] Ignoring dust transfer ${event.signature}: ${reason}`);
    db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
    return { status: "IGNORED_DUST", reason };
  }

  // Optional Max Deposit Cap Guard (`MAX_DEPOSIT_SOL`, 0 = uncapped):
  // Immediately auto-refund 100% of raw tokens BEFORE any swap or fee skim when configured.
  if (config.maxDepositLamports > 0n && valuation.estimatedLamports > config.maxDepositLamports) {
    const reason = `Deposit worth ${valuation.estimatedSol.toFixed(4)} SOL exceeds MAX_DEPOSIT_SOL (${config.maxDepositSol} SOL) — auto-refunding 100% raw tokens`;
    console.warn(`[entry] ${reason}`);
    const refundSig = await refundTokensToSender(connection, config, {
      strategyKeypair: strategy.keypair,
      recipientWallet: senderPubkey,
      tokenMint: tokenMintPubkey,
      tokenProgramId,
      rawAmount: event.rawAmount,
      decimals: event.decimals,
    });
    db.insertPayout({
      recipient_wallet: event.senderWallet,
      payout_type: "REFUND",
      trigger_signature: event.signature,
      payout_signature: refundSig,
      gross_sol_lamports: 0n,
      protocol_fee_lamports: 0n,
      net_sol_lamports: 0n,
      notes: reason,
    });
    db.updateSignatureStatus(event.signature, "REFUNDED_OVER_CAP", "ENTRY", reason);
    return { status: "REFUNDED_OVER_CAP", refundSignature: refundSig, reason };
  }

  // Reserve the Boomerang Bookmark slice BEFORE swaps/LP so it stays untouched
  const boomerangRawAmount = calculateBoomerangCarveOutRaw({
    totalTokenRaw: event.rawAmount,
    estimatedDepositLamports: valuation.estimatedLamports,
    carveOutSolLamports: config.boomerangCarveOutLamports,
    maxPctBps: config.boomerangMaxPctBps,
  });

  // Track unspent working tokens + reserved boomerang + swapped SOL for refund-on-failure safety
  let remainingWorkingTokens =
    event.rawAmount > boomerangRawAmount ? event.rawAmount - boomerangRawAmount : 0n;
  let accumulatedRefundableSol = 0n;
  let positionOpened = false;

  // Near-spot market price used to reject mispriced / manipulated pools (finding #4)
  const marketLamportsPerRaw = config.dryRun
    ? undefined
    : await getMarketLamportsPerRaw(config, event.mint, event.rawAmount, valuation.estimatedLamports);

  try {
    // 2. Discover best TOKEN/WSOL Meteora DLMM pool (Datapi + on-chain PDA check)
    let pool = await findBestDlmmPool(config, event.mint, connection);
    const needsNewPool = !pool && config.autoCreateMissingPool;

    // Check an existing pool's price BEFORE spending anything (throws -> full refund below)
    if (pool && marketLamportsPerRaw !== undefined) {
      await checkPoolPriceAgainstMarket(connection, {
        poolAddress: pool.address,
        marketLamportsPerRaw,
        maxDeviationBps: config.poolPriceMaxDeviationBps,
      });
    }

    if (!pool && !needsNewPool) {
      const reason = `No active Meteora DLMM TOKEN/WSOL pool found for ${event.mint} (AUTO_CREATE_MISSING_POOL=false)`;
      console.warn(`[entry] ${reason} — refunding 100% of tokens to ${event.senderWallet}`);
      const refundSig = await refundTokensToSender(connection, config, {
        strategyKeypair: strategy.keypair,
        recipientWallet: senderPubkey,
        tokenMint: tokenMintPubkey,
        tokenProgramId,
        rawAmount: event.rawAmount,
        decimals: event.decimals,
      });
      db.insertPayout({
        recipient_wallet: event.senderWallet,
        payout_type: "REFUND",
        trigger_signature: event.signature,
        payout_signature: refundSig,
        gross_sol_lamports: 0n,
        protocol_fee_lamports: 0n,
        net_sol_lamports: 0n,
        notes: reason,
      });
      db.updateSignatureStatus(event.signature, "FAILED", "ENTRY", reason);
      return { status: "REFUNDED", refundSignature: refundSig, reason };
    }

    // Anti-grief guard on brand-new pool creation:
    // Require >= MIN_DEPOSIT_NEW_POOL_SOL (0.50 SOL) when no Meteora DLMM pool exists yet,
    // and self-fund the extra pool + bin-array rent skim (~0.155 SOL) upfront.
    const requiredRentSkimLamports =
      config.rentSkimLamports + (needsNewPool ? config.poolCreationRentSkimLamports : 0n);

    if (needsNewPool) {
      const minForNewPoolLamports = config.minDepositNewPoolLamports;
      if (valuation.estimatedLamports < minForNewPoolLamports) {
        const reason = `Token ${event.mint} has no Meteora DLMM pool yet; birthing a new pool requires >= ${config.minDepositNewPoolSol} SOL deposit (received ${valuation.estimatedSol.toFixed(
          4
        )} SOL) — refunding 100%`;
        console.warn(`[entry] ${reason}`);
        const refundSig = await refundTokensToSender(connection, config, {
          strategyKeypair: strategy.keypair,
          recipientWallet: senderPubkey,
          tokenMint: tokenMintPubkey,
          tokenProgramId,
          rawAmount: event.rawAmount,
          decimals: event.decimals,
        });
        db.insertPayout({
          recipient_wallet: event.senderWallet,
          payout_type: "REFUND",
          trigger_signature: event.signature,
          payout_signature: refundSig,
          gross_sol_lamports: 0n,
          protocol_fee_lamports: 0n,
          net_sol_lamports: 0n,
          notes: reason,
        });
        db.updateSignatureStatus(event.signature, "FAILED", "ENTRY", reason);
        return { status: "REFUNDED", refundSignature: refundSig, reason };
      }
    }

    // 3. Resolve underlying token metadata (symbol, name, image, decimals)
    const tokenMeta = await fetchTokenMetadata(connection, config, event.mint, event.decimals);
    const decimals = tokenMeta.decimals;

    // 4a. Combined Upfront Rent Skim (0.065 SOL, +0.155 SOL if creating new pool) + Deposit Fee (0.5%)
    const { entryFeeLamports, totalUpfrontSolTargetLamports } = calculateEntryFeeAndRentLamports({
      estimatedDepositLamports: valuation.estimatedLamports,
      rentSkimLamports: requiredRentSkimLamports,
      entryFeeBps: config.entryFeeBps,
    });

    const upfrontQuote = await getQuoteForTargetSolOut(config, {
      inputMint: event.mint,
      targetSolLamports: totalUpfrontSolTargetLamports,
      totalTokenAmount: remainingWorkingTokens,
      totalEstimatedSolLamports: valuation.estimatedLamports,
    });

    const upfrontSwapResult = await executeJupiterSwap(connection, config, {
      quote: upfrontQuote,
      signer: strategy.keypair,
      wrapAndUnwrapSol: true,
    });

    const expectedAfterUpfront =
      remainingWorkingTokens > upfrontSwapResult.inAmount
        ? remainingWorkingTokens - upfrontSwapResult.inAmount
        : 0n;
    if (!config.dryRun) {
      const actualBalance = await readOnChainTokenBalance(
        connection,
        strategy.publicKey,
        tokenMintPubkey,
        tokenProgramId
      );
      const actualWorking =
        actualBalance > boomerangRawAmount ? actualBalance - boomerangRawAmount : 0n;
      remainingWorkingTokens =
        actualWorking < expectedAfterUpfront ? actualWorking : expectedAfterUpfront;
    } else {
      remainingWorkingTokens = expectedAfterUpfront;
    }
    accumulatedRefundableSol += upfrontSwapResult.outAmount;

    if (remainingWorkingTokens <= 0n) {
      throw new Error("Remaining token amount after rent skim and boomerang carve-out is zero");
    }

    // 4a.5 Permissionlessly deploy the new Meteora DLMM pool now that rent SOL is self-funded!
    if (!pool) {
      // Seed the new pool at the near-spot market price (not the full-deposit price incl. impact)
      const pricePerLamport =
        marketLamportsPerRaw ?? Number(valuation.estimatedLamports) / Number(event.rawAmount);
      pool = await withRetry("createPoolIfMissing", () =>
        createPoolIfMissing(connection, config, {
          tokenMint: tokenMintPubkey,
          payer: strategy.keypair,
          pricePerLamport,
        })
      );
      if (!pool) {
        throw new Error(`Failed to deploy permissionless Meteora DLMM pool for ${event.mint}`);
      }
      // Give RPC a brief moment to propagate the newly created LbPair account before DLMM.create
      if (!config.dryRun) {
        await new Promise((r) => setTimeout(r, 1200));
      }
    }

    // 4b. Strategy-specific SOL leg swap (BALANCED=20%, TIGHT=40%, UPONLY=0%)
    let solForLpLamports = 0n;
    if (strategy.solSwapRatio > 0) {
      const swapBps = BigInt(Math.round(strategy.solSwapRatio * 10_000));
      const tokenToSwapForSol = (remainingWorkingTokens * swapBps) / 10_000n;

      if (tokenToSwapForSol > 0n) {
        const solBeforeLeg = config.dryRun
          ? 0n
          : BigInt(await connection.getBalance(strategy.publicKey, "confirmed"));

        const solLegQuote = await getJupiterQuote(config, {
          inputMint: event.mint,
          outputMint: WSOL_MINT_STR,
          amount: tokenToSwapForSol,
          slippageBps: config.slippageBps,
          swapMode: "ExactIn",
        });

        const solLegSwap = await executeJupiterSwap(connection, config, {
          quote: solLegQuote,
          signer: strategy.keypair,
          wrapAndUnwrapSol: true,
        });

        const expectedAfterLeg =
          remainingWorkingTokens > solLegSwap.inAmount
            ? remainingWorkingTokens - solLegSwap.inAmount
            : 0n;
        if (!config.dryRun) {
          const [actualBalance, solAfterLeg] = await Promise.all([
            readOnChainTokenBalance(connection, strategy.publicKey, tokenMintPubkey, tokenProgramId),
            connection.getBalance(strategy.publicKey, "confirmed"),
          ]);
          const actualWorking =
            actualBalance > boomerangRawAmount ? actualBalance - boomerangRawAmount : 0n;
          remainingWorkingTokens =
            actualWorking < expectedAfterLeg ? actualWorking : expectedAfterLeg;
          const actualSolGain =
            BigInt(solAfterLeg) > solBeforeLeg ? BigInt(solAfterLeg) - solBeforeLeg : 0n;
          solForLpLamports =
            actualSolGain > 0n && actualSolGain < solLegSwap.outAmount
              ? actualSolGain
              : solLegSwap.outAmount;
        } else {
          remainingWorkingTokens = expectedAfterLeg;
          solForLpLamports = solLegSwap.outAmount;
        }
        accumulatedRefundableSol += solForLpLamports;
      }
    }

    // 5. Open isolated Meteora DLMM PositionV2 (owned by on-chain Pinocchio Vault PDA when enabled!)
    const openResult = await withRetry(
      "openMeteoraPosition",
      () =>
      openMeteoraPosition(connection, config, {
        poolAddress: pool.address,
        strategy,
        tokenAmountRaw: remainingWorkingTokens,
        solAmountLamports: solForLpLamports,
        isTokenX: pool.isTokenX,
        ownerWallet: senderPubkey,
        tokenMint: tokenMintPubkey,
        tokenDecimals: decimals,
        tokenProgramId,
        marketLamportsPerRaw,
      }),
      3,
      // Never retry once a vault may have been funded, or when the pool price is rejected
      (err) =>
        !(err instanceof VaultFundsReleasedError) &&
        !(err instanceof Error && err.message.includes("refusing to LP"))
    );
    positionOpened = true;

    // 6. Bounce Boomerang Bookmark tokens right back to senderWallet (NO custom zLP mint!)
    const boomerangSig = await withRetry("sendBoomerangBookmark", () =>
      transferUnderlyingTokens(connection, config, {
        senderKeypair: strategy.keypair,
        recipientWallet: senderPubkey,
        tokenMint: tokenMintPubkey,
        tokenProgramId,
        rawAmount: boomerangRawAmount,
        decimals,
        label: "BOOMERANG",
      })
    );

    // 7. Forward 0.5% deposit fee to treasury (if distinct wallet) & record position in SQLite
    let entryFeeTxSig: string | null = null;
    if (entryFeeLamports > 0n) {
      try {
        entryFeeTxSig = await forwardEntryFeeToTreasury(connection, config, {
          strategyKeypair: strategy.keypair,
          entryFeeLamports,
        });
      } catch (feeErr) {
        console.warn(
          `[entry] Deposit fee treasury transfer failed (retained in strategy wallet):`,
          feeErr instanceof Error ? feeErr.message : String(feeErr)
        );
      }
    }

    // Use positionPubkey as receipt_mint identifier (no separate Token-2022 mint created)
    const position = db.insertPosition({
      receipt_mint: openResult.positionPubkey.toBase58(),
      position_pubkey: openResult.positionPubkey.toBase58(),
      vault_pda: openResult.vaultPda ?? null,
      pool_address: pool.address,
      strategy: strategy.name,
      strategy_wallet: strategy.address,
      owner_wallet: event.senderWallet,
      token_mint: event.mint,
      token_symbol: tokenMeta.symbol,
      token_name: tokenMeta.name,
      token_image: tokenMeta.image,
      token_decimals: decimals,
      token_program_id: tokenProgramId.toBase58(),
      is_token_x: pool.isTokenX,
      lower_bin_id: openResult.lowerBinId,
      upper_bin_id: openResult.upperBinId,
      entry_active_bin_id: openResult.activeBinId,
      entry_token_amount: event.rawAmount.toString(),
      entry_sol_value: valuation.estimatedSol,
      boomerang_raw_amount: boomerangRawAmount.toString(),
      initial_receipt_supply: RECEIPT_TOTAL_SUPPLY_RAW,
      entry_signature: event.signature,
      open_tx_signature: openResult.signature,
    });

    if (entryFeeLamports > 0n) {
      db.insertPayout({
        position_id: position.id,
        receipt_mint: position.receipt_mint,
        recipient_wallet: config.protocolFeeWallet.toBase58(),
        payout_type: "ENTRY_FEE",
        trigger_signature: event.signature,
        payout_signature: entryFeeTxSig,
        receipt_burned_raw: 0,
        gross_sol_lamports: valuation.estimatedLamports,
        protocol_fee_lamports: entryFeeLamports,
        rent_refunded_lamports: 0n,
        net_sol_lamports: entryFeeLamports,
        notes: `Deposit fee (${config.entryFeeBps} bps = ${(config.entryFeeBps / 100).toFixed(
          2
        )}%) collected on entry; boomerang=${boomerangRawAmount.toString()} raw`,
      });
    }

    db.updateSignatureStatus(event.signature, "COMPLETED", "ENTRY");

    const ptsAwarded = awardEntryPoints(db, position, { createdNewPool: needsNewPool });
    schedulePointsSnapshotSync(db, config);

    console.log(
      `[entry] Opened ${strategy.name} LP for ${event.senderWallet}: pos=${position.position_pubkey}, bins=[${position.lower_bin_id}..${position.upper_bin_id}], value=${(
        Number(valuation.estimatedLamports) / LAMPORTS_PER_SOL
      ).toFixed(4)} SOL, entryFee=${(Number(entryFeeLamports) / LAMPORTS_PER_SOL).toFixed(
        5
      )} SOL, boomerang=${boomerangRawAmount.toString()} raw (${boomerangSig}), zapPoints=+${
        ptsAwarded.entryPoints + ptsAwarded.poolBirthPoints
      }`
    );

    return {
      status: "OPENED",
      position,
      entryFeeLamports,
      boomerangRawAmount,
      boomerangSignature: boomerangSig,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[entry] Entry failed for ${event.signature}: ${errMsg}`);

    if (err instanceof VaultFundsReleasedError) {
      // The vault was funded and its contents were swept to the owner (or remain in the owner's vault,
      // which the owner can withdraw directly). Return ONLY the reserved boomerang tokens: refunding the
      // working tokens / SOL leg again would pay twice from the keeper float. The upfront skim is kept
      // to cover the rent already spent on Tx 1.
      const note = `Vault open failed after funding (vault=${err.vaultPda}, rescued=${err.rescued}); funds returned via vault; boomerang refunded`;
      if (!err.rescued) {
        console.error(`[entry] CRITICAL: ${note} — rescue failed, funds remain in owner-controlled vault`);
      }
      let refundSig: string | null = null;
      try {
        refundSig = await refundTokensToSender(connection, config, {
          strategyKeypair: strategy.keypair,
          recipientWallet: senderPubkey,
          tokenMint: tokenMintPubkey,
          tokenProgramId,
          rawAmount: boomerangRawAmount,
          decimals: event.decimals,
        });
      } catch (refundErr) {
        console.error(
          `[entry] Boomerang refund after vault release failed:`,
          refundErr instanceof Error ? refundErr.message : String(refundErr)
        );
      }
      db.insertPayout({
        recipient_wallet: event.senderWallet,
        payout_type: "REFUND",
        trigger_signature: event.signature,
        payout_signature: refundSig,
        gross_sol_lamports: 0n,
        protocol_fee_lamports: 0n,
        net_sol_lamports: 0n,
        notes: `${note}: ${errMsg}`,
      });
      db.updateSignatureStatus(event.signature, "FAILED", "ENTRY", `${note}: ${errMsg}`);
      return { status: "REFUNDED", refundSignature: refundSig ?? undefined, reason: errMsg };
    }

    if (!positionOpened) {
      // Safety net: refund unspent working tokens + reserved boomerang + any swapped SOL
      try {
        const refundSig = await refundTokensToSender(connection, config, {
          strategyKeypair: strategy.keypair,
          recipientWallet: senderPubkey,
          tokenMint: tokenMintPubkey,
          tokenProgramId,
          rawAmount: remainingWorkingTokens + boomerangRawAmount,
          decimals: event.decimals,
          solLamportsToRefund: accumulatedRefundableSol,
        });
        db.insertPayout({
          recipient_wallet: event.senderWallet,
          payout_type: "REFUND",
          trigger_signature: event.signature,
          payout_signature: refundSig,
          gross_sol_lamports: accumulatedRefundableSol,
          protocol_fee_lamports: 0n,
          net_sol_lamports: accumulatedRefundableSol,
          notes: `Auto-refund after entry error: ${errMsg}`,
        });
        db.updateSignatureStatus(event.signature, "FAILED", "ENTRY", errMsg);
        return { status: "REFUNDED", refundSignature: refundSig, reason: errMsg };
      } catch (refundErr) {
        const combined = `${errMsg} | Refund also failed: ${
          refundErr instanceof Error ? refundErr.message : String(refundErr)
        }`;
        console.error(`[entry] CRITICAL refund failure for ${event.signature}: ${combined}`);
        db.updateSignatureStatus(event.signature, "FAILED", "ENTRY", combined);
        return { status: "FAILED", reason: combined };
      }
    }

    db.updateSignatureStatus(event.signature, "FAILED", "ENTRY", errMsg);
    return { status: "FAILED", reason: errMsg };
  }
}
