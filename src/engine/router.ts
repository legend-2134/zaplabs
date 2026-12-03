import { PublicKey, type Connection } from "@solana/web3.js";
import {
  SOL_ESCAPE_MAX_LAMPORTS,
  SOL_ESCAPE_MIN_LAMPORTS,
  WSOL_MINT_STR,
  type AppConfig,
} from "../config";
import type { SignatureSource, ZapDatabase } from "../db/schema";
import { executeEntry, transferUnderlyingTokens, type EntryResult } from "./entry";
import {
  executeBookmarkFeeHarvest,
  executeBookmarkFullExit,
  type ExitResult,
} from "./exit";

export interface IncomingTransferEvent {
  signature: string;
  source: SignatureSource;
  senderWallet: string;
  destinationWallet: string;
  mint: string;
  rawAmount: bigint;
  decimals: number;
  tokenProgramId: string;
  isNativeSol?: boolean;
  timestamp?: number;
}

export interface RouterContext {
  connection: Connection;
  config: AppConfig;
  db: ZapDatabase;
}

export type RouteResult =
  | { route: "IGNORED"; reason: string }
  | { route: "ENTRY"; result: EntryResult }
  | { route: "EXIT"; result: ExitResult }
  | { route: "FEE_HARVEST"; result: ExitResult };

export type BookmarkCommandClassification =
  | "FULL_EXIT"
  | "FEE_HARVEST"
  | "NEW_ENTRY_CANDIDATE"
  | "AMBIGUOUS";

/**
 * Price-invariant BigInt classification of an incoming token transfer when the sender
 * ALREADY has an `OPEN` position for `(owner_wallet, token_mint)`:
 *
 * Completely independent of token SOL/USD price (works identically if the token pumps 50x
 * or dumps -99% while in LP!):
 * - `sentRawAmount <= 110% of boomerang`:
 *     - `>= 85% of boomerang` -> `FULL_EXIT` (`Tap Max`)
 *     - `< 85% of boomerang`  -> `FEE_HARVEST` (`Tap 50%`)
 * - `sentRawAmount > 150% of boomerang` -> `NEW_ENTRY_CANDIDATE` (user sending a 2nd big bag)
 * - `110% < sentRawAmount <= 150%`      -> `AMBIGUOUS` (ignored safely)
 */
export function classifyBookmarkTransfer(
  sentRawAmount: bigint,
  boomerangRawAmount: bigint
): BookmarkCommandClassification {
  if (sentRawAmount <= 0n || boomerangRawAmount <= 0n) {
    return "NEW_ENTRY_CANDIDATE";
  }

  const maxUpperBound = (boomerangRawAmount * 110n) / 100n;
  const maxLowerBound = (boomerangRawAmount * 85n) / 100n;
  const newEntryThreshold = (boomerangRawAmount * 150n) / 100n;

  if (sentRawAmount <= maxUpperBound) {
    if (sentRawAmount >= maxLowerBound) {
      return "FULL_EXIT";
    }
    return "FEE_HARVEST";
  }

  if (sentRawAmount > newEntryThreshold) {
    return "NEW_ENTRY_CANDIDATE";
  }

  return "AMBIGUOUS";
}

/**
 * Checks whether a native SOL transfer falls inside the escape-hatch trigger band
 * (`0.0005 SOL` to `0.01 SOL`).
 */
export function isNativeSolEscapeTrigger(lamports: bigint): boolean {
  return lamports >= SOL_ESCAPE_MIN_LAMPORTS && lamports <= SOL_ESCAPE_MAX_LAMPORTS;
}

const walletMutexTails = new Map<string, Promise<void>>();

/**
 * Serializes all swaps, Meteora position opens/closes, and token transfers touching
 * any of the specified wallet addresses (acquired in sorted order to prevent deadlocks).
 * Guarantees 5 simultaneous deposits in the same Solana block execute strictly one-by-one
 * per strategy wallet without racing on WSOL or token ATA balances.
 */
export async function withWalletsMutex<T>(
  walletAddresses: string[],
  fn: () => Promise<T>
): Promise<T> {
  const uniqueSorted = Array.from(new Set(walletAddresses.filter(Boolean))).sort();
  if (uniqueSorted.length === 0) return fn();

  const acquireNext = async (idx: number): Promise<T> => {
    if (idx >= uniqueSorted.length) {
      return fn();
    }
    const key = uniqueSorted[idx];
    const previous = walletMutexTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    walletMutexTails.set(key, tail);

    await previous;
    try {
      return await acquireNext(idx + 1);
    } finally {
      release();
      if (walletMutexTails.get(key) === tail) {
        walletMutexTails.delete(key);
      }
    }
  };

  return acquireNext(0);
}

/**
 * Legacy helper retained for backward-compatible unit tests.
 */
export function isFeeHarvestCommand(rawAmount: bigint): boolean {
  if (rawAmount === 99n) return true;
  if (rawAmount > 100n && rawAmount % 100n === 99n) return true;
  return false;
}

/**
 * Price-Invariant Boomerang Bookmark Router:
 * 1. Ignores zero amounts, unknown destinations, and internal self-transfers from our own wallets.
 * 2. Native SOL Escape Hatch (`0.0005`–`0.01 SOL`):
 *    - If sender has an `OPEN` position -> 100% Full Exit (or Fee Harvest if sent to `@claimlp`) + refund trigger SOL.
 *    - Otherwise ignore native SOL (e.g. gas top-ups).
 * 3. SPL / Token-2022 Transfers:
 *    - Look up `OPEN` position matching `(owner_wallet = senderWallet, token_mint = event.mint)`.
 *    - CASE A (`OPEN` position exists):
 *      - If sent to `@claimlp` and `sentRawAmount <= 110% * boomerang` -> Fee Harvest + bounce back!
 *      - Else classify via price-invariant `classifyBookmarkTransfer(sentRawAmount, boomerang_raw_amount)`:
 *        - `FULL_EXIT` (`85%`–`110%` / Tap `Max`) -> 100% Full Exit!
 *        - `FEE_HARVEST` (`< 85%` / Tap `50%`) -> Claim Fees + bounce `sentRawAmount` right back!
 *        - `NEW_ENTRY_CANDIDATE` (`> 150%`) -> Entry flow (requires `>= 0.25 SOL` live valuation).
 *    - CASE B (No `OPEN` position exists):
 *      - If sent to a strategy wallet (`@zaplp` / `@uponlylp` / `@tightlp`) -> Entry flow (`>= 0.25 SOL`).
 */
export async function routeIncomingTransfer(
  ctx: RouterContext,
  event: IncomingTransferEvent
): Promise<RouteResult> {
  const { config, db } = ctx;

  // Determine wallets to serialize: destination wallet + (if an open position exists on another wallet)
  // that position's owning strategy wallet, locked in deterministic sorted order.
  const lockWallets = [event.destinationWallet];
  if (!event.isNativeSol && event.mint !== WSOL_MINT_STR) {
    const existing = db.findOpenPositionForOwnerAndMint(
      event.senderWallet,
      event.mint,
      event.destinationWallet
    );
    if (existing && existing.strategy_wallet !== event.destinationWallet) {
      lockWallets.push(existing.strategy_wallet);
    }
  } else if (event.isNativeSol && isNativeSolEscapeTrigger(event.rawAmount)) {
    const openPos = db.findOpenPositionsForOwner(event.senderWallet, event.destinationWallet)[0];
    if (openPos && openPos.strategy_wallet !== event.destinationWallet) {
      lockWallets.push(openPos.strategy_wallet);
    }
  }

  return withWalletsMutex(lockWallets, () => routeIncomingTransferSerialized(ctx, event));
}

async function routeIncomingTransferSerialized(
  ctx: RouterContext,
  event: IncomingTransferEvent
): Promise<RouteResult> {
  const { config, db } = ctx;

  // 1. Ignore non-positive amount
  if (event.rawAmount <= 0n) {
    const reason = "Ignored non-positive transfer amount";
    db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
    return { route: "IGNORED", reason };
  }

  // 2. Verify destination is one of our monitored wallets (3 strategies + optional @claimlp)
  const receivingWallet = config.monitoredWallets.get(event.destinationWallet);
  if (!receivingWallet) {
    const reason = `Destination ${event.destinationWallet} is not a configured Pump-Zap-LP wallet`;
    db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
    return { route: "IGNORED", reason };
  }

  // 3. Ignore internal transfers originating from any of our own monitored wallets
  if (config.monitoredWallets.has(event.senderWallet)) {
    const reason = `Ignored internal transfer from monitored wallet ${event.senderWallet}`;
    db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
    return { route: "IGNORED", reason };
  }

  // 4. Native SOL Escape Hatch (`0.0005`–`0.01 SOL`)
  if (event.isNativeSol) {
    if (!isNativeSolEscapeTrigger(event.rawAmount)) {
      const reason = `Ignored native SOL transfer (${event.rawAmount.toString()} lamports outside escape hatch band)`;
      db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
      return { route: "IGNORED", reason };
    }

    const openPositions = db.findOpenPositionsForOwner(
      event.senderWallet,
      receivingWallet.isClaimOnly ? undefined : receivingWallet.address
    );

    if (openPositions.length === 0) {
      const reason = `Ignored micro-SOL transfer from ${event.senderWallet} (no OPEN positions found)`;
      db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
      return { route: "IGNORED", reason };
    }

    const targetPosition = openPositions[0];
    if (receivingWallet.isClaimOnly) {
      const result = await executeBookmarkFeeHarvest(ctx, event, targetPosition, receivingWallet);
      return { route: "FEE_HARVEST", result };
    }

    const result = await executeBookmarkFullExit(ctx, event, targetPosition, receivingWallet, {
      extraRefundSolLamports: event.rawAmount,
      notePrefix: "Native SOL Escape Hatch Full Exit",
    });
    return { route: "EXIT", result };
  }

  // Ignore raw WSOL token transfers
  if (event.mint === WSOL_MINT_STR) {
    const reason = "Ignored raw WSOL token transfer";
    db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
    return { route: "IGNORED", reason };
  }

  // 5. Check SQLite FIRST for an OPEN position matching (owner_wallet, token_mint)
  const openPosition = db.findOpenPositionForOwnerAndMint(
    event.senderWallet,
    event.mint,
    receivingWallet.isClaimOnly ? undefined : receivingWallet.address
  );

  if (openPosition) {
    const boomerangRaw = BigInt(openPosition.boomerang_raw_amount || "0");
    const classification = classifyBookmarkTransfer(event.rawAmount, boomerangRaw);

    // Anti-spam (finding #6): a fee-harvest trigger must be a meaningful slice of the bookmark
    // (the app's "50%" button). Tiny sends would otherwise make us pay for claim + settle + bounce.
    if (
      classification === "FEE_HARVEST" &&
      event.rawAmount * 10_000n < boomerangRaw * BigInt(config.feeHarvestMinBookmarkBps)
    ) {
      const reason = `Ignored dust bookmark send (${event.rawAmount.toString()} raw < ${
        config.feeHarvestMinBookmarkBps / 100
      }% of boomerang ${boomerangRaw.toString()})`;
      db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
      return { route: "IGNORED", reason };
    }

    // Sending bookmark tokens (50% or Max) to dedicated @claimlp ALWAYS harvests fees + bounces back!
    if (
      receivingWallet.isClaimOnly &&
      (classification === "FEE_HARVEST" || classification === "FULL_EXIT")
    ) {
      const result = await executeBookmarkFeeHarvest(ctx, event, openPosition, receivingWallet);
      return { route: "FEE_HARVEST", result };
    }

    if (classification === "FULL_EXIT") {
      const result = await executeBookmarkFullExit(ctx, event, openPosition, receivingWallet);
      return { route: "EXIT", result };
    }

    if (classification === "FEE_HARVEST") {
      const result = await executeBookmarkFeeHarvest(ctx, event, openPosition, receivingWallet);
      return { route: "FEE_HARVEST", result };
    }

    if (classification === "AMBIGUOUS") {
      // Return the tokens instead of silently keeping them (finding #8)
      let reason = `Ambiguous token transfer (${event.rawAmount.toString()} raw vs boomerang ${boomerangRaw.toString()} raw)`;
      try {
        const sig = await transferUnderlyingTokens(ctx.connection, config, {
          senderKeypair: receivingWallet.keypair,
          recipientWallet: new PublicKey(event.senderWallet),
          tokenMint: new PublicKey(event.mint),
          tokenProgramId: new PublicKey(event.tokenProgramId),
          rawAmount: event.rawAmount,
          decimals: event.decimals,
          label: "AMBIGUOUS_RETURN",
        });
        reason += ` — returned to sender (${sig})`;
      } catch (err) {
        reason += ` — return failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
      return { route: "IGNORED", reason };
    }

    // classification === "NEW_ENTRY_CANDIDATE" (> 150% of boomerang): fall through to Entry check!
  }

  // 6. New Entry Flow (only on the 3 strategy wallets, never on @claimlp)
  const receivingStrategy = config.walletToStrategy.get(event.destinationWallet);
  if (!receivingStrategy) {
    const reason = `Received ${event.mint} on @claimlp without matching OPEN position bookmark`;
    db.updateSignatureStatus(event.signature, "IGNORED", "IGNORED", reason);
    return { route: "IGNORED", reason };
  }

  const result = await executeEntry(ctx, event, receivingStrategy);
  return { route: "ENTRY", result };
}
