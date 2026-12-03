import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { WSOL_MINT_STR, type AppConfig } from "../config";
import {
  isNativeSolEscapeTrigger,
  routeIncomingTransfer,
  type IncomingTransferEvent,
  type RouteResult,
  type RouterContext,
} from "../engine/router";

export interface HeliusTokenTransfer {
  fromUserAccount?: string;
  toUserAccount?: string;
  fromTokenAccount?: string;
  toTokenAccount?: string;
  tokenAmount: number;
  mint: string;
  tokenStandard?: string;
  rawTokenAmount?: {
    tokenAmount: string;
    decimals: number;
  };
}

export interface HeliusTokenBalanceChange {
  userAccount?: string;
  tokenAccount?: string;
  mint: string;
  rawTokenAmount: {
    tokenAmount: string;
    decimals: number;
  };
}

export interface HeliusAccountData {
  account: string;
  nativeBalanceChange?: number;
  tokenBalanceChanges?: HeliusTokenBalanceChange[];
}

export interface HeliusEnhancedTransaction {
  signature: string;
  type?: string;
  timestamp?: number;
  feePayer?: string;
  transactionError?: unknown;
  tokenTransfers?: HeliusTokenTransfer[];
  nativeTransfers?: Array<{
    fromUserAccount?: string;
    toUserAccount?: string;
    amount: number;
  }>;
  accountData?: HeliusAccountData[];
}

function uiAmountToRawBigInt(uiAmount: number, decimals: number): bigint {
  if (!Number.isFinite(uiAmount) || uiAmount <= 0) return 0n;
  const fixed = uiAmount.toFixed(Math.min(decimals, 12));
  const [wholePart, fracPart = ""] = fixed.split(".");
  const paddedFrac = fracPart.padEnd(decimals, "0").slice(0, decimals);
  const rawStr = `${wholePart}${paddedFrac}`.replace(/^0+(?=\d)/, "");
  return BigInt(rawStr || "0");
}

/**
 * Extracts normalized incoming SPL / Token-2022 transfers targeting one of our 3 strategy wallets
 * from a Helius Enhanced Transaction payload.
 */
export function parseHeliusEnhancedTransaction(
  tx: HeliusEnhancedTransaction,
  config: AppConfig
): IncomingTransferEvent[] {
  if (!tx || !tx.signature || tx.transactionError) {
    return [];
  }

  // Ignore transactions initiated/paid by any of our own monitored wallets
  // (e.g. our own Boomerang bounce-backs, Meteora removeLiquidity, claimSwapFee, Jupiter swaps)
  if (tx.feePayer && config.monitoredWallets.has(tx.feePayer)) {
    return [];
  }

  const events: IncomingTransferEvent[] = [];

  // Index exact raw token balance deltas from `accountData` when available (highest precision!)
  const balanceChangeLookup = new Map<
    string,
    { rawAmount: bigint; decimals: number }
  >();
  for (const acc of tx.accountData ?? []) {
    for (const change of acc.tokenBalanceChanges ?? []) {
      if (!change.userAccount || !change.mint || !change.rawTokenAmount) continue;
      const raw = BigInt(change.rawTokenAmount.tokenAmount || "0");
      if (raw > 0n) {
        const key = `${change.userAccount}:${change.mint}`;
        balanceChangeLookup.set(key, {
          rawAmount: raw,
          decimals: change.rawTokenAmount.decimals,
        });
      }
    }
  }

  for (const transfer of tx.tokenTransfers ?? []) {
    const dest = transfer.toUserAccount;
    const sender = transfer.fromUserAccount || tx.feePayer;
    if (!dest || !sender || !transfer.mint) continue;
    if (!config.monitoredWallets.has(dest)) continue;
    if (config.monitoredWallets.has(sender)) continue;

    let rawAmount = 0n;
    let decimals = 6;

    const exactChange = balanceChangeLookup.get(`${dest}:${transfer.mint}`);
    if (exactChange) {
      rawAmount = exactChange.rawAmount;
      decimals = exactChange.decimals;
    } else if (transfer.rawTokenAmount?.tokenAmount) {
      rawAmount = BigInt(transfer.rawTokenAmount.tokenAmount);
      decimals = transfer.rawTokenAmount.decimals;
    } else if (typeof transfer.tokenAmount === "number" && transfer.tokenAmount > 0) {
      // Fallback: decimal conversion (receipt tokens use 2 decimals, pump tokens use 6)
      decimals = transfer.tokenStandard === "FungibleAsset" ? 6 : 6;
      rawAmount = uiAmountToRawBigInt(transfer.tokenAmount, decimals);
    }

    if (rawAmount <= 0n) continue;

    const isToken2022 =
      transfer.tokenStandard?.toLowerCase().includes("2022") ||
      transfer.tokenStandard?.toLowerCase().includes("token2022");

    events.push({
      signature: tx.signature,
      source: "webhook",
      senderWallet: sender,
      destinationWallet: dest,
      mint: transfer.mint,
      rawAmount,
      decimals,
      tokenProgramId: (isToken2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(),
      isNativeSol: false,
      timestamp: tx.timestamp ? tx.timestamp * 1000 : Date.now(),
    });
  }

  // Fallback: check native SOL escape-hatch triggers (0.0005 - 0.01 SOL) when no token transfer matched
  if (events.length === 0) {
    for (const native of tx.nativeTransfers ?? []) {
      const dest = native.toUserAccount;
      const sender = native.fromUserAccount || tx.feePayer;
      if (!dest || !sender) continue;
      if (!config.monitoredWallets.has(dest)) continue;
      if (config.monitoredWallets.has(sender)) continue;
      const lamports = BigInt(Math.max(0, Math.floor(native.amount || 0)));
      if (!isNativeSolEscapeTrigger(lamports)) continue;

      events.push({
        signature: tx.signature,
        source: "webhook",
        senderWallet: sender,
        destinationWallet: dest,
        mint: WSOL_MINT_STR,
        rawAmount: lamports,
        decimals: 9,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
        isNativeSol: true,
        timestamp: tx.timestamp ? tx.timestamp * 1000 : Date.now(),
      });
    }
  }

  return events;
}

/**
 * Resolves the exact on-chain Token Program ID (`TOKEN_PROGRAM_ID` vs `TOKEN_2022_PROGRAM_ID`)
 * and decimals for an incoming mint when not explicitly supplied by Helius.
 */
async function enrichTokenProgramAndDecimals(
  ctx: RouterContext,
  event: IncomingTransferEvent
): Promise<IncomingTransferEvent> {
  if (ctx.config.dryRun || event.isNativeSol) return event;
  try {
    const mintInfo = await ctx.connection.getParsedAccountInfo(new PublicKey(event.mint), "confirmed");
    if (mintInfo.value) {
      const owner = mintInfo.value.owner.toBase58();
      const parsedData = mintInfo.value.data;
      const decimals =
        parsedData && "parsed" in parsedData && parsedData.parsed?.info?.decimals != null
          ? Number(parsedData.parsed.info.decimals)
          : event.decimals;
      return {
        ...event,
        tokenProgramId: owner,
        decimals,
      };
    }
  } catch {
    // Keep parsed defaults
  }
  return event;
}

/**
 * Handles an incoming HTTP POST to `/webhook/helius`.
 * Acquires the SQLite idempotency lock BEFORE routing so webhook retries are strictly no-ops.
 */
export async function handleHeliusWebhookRequest(
  req: Request,
  ctx: RouterContext
): Promise<Response> {
  const { config, db } = ctx;

  // Strict webhook shared-secret verification when HELIUS_WEBHOOK_SECRET is configured
  const expectedSecret = config.heliusWebhookSecret || config.heliusWebhookAuthHeader;
  if (expectedSecret) {
    const authHeader = req.headers.get("authorization") ?? "";
    if (authHeader !== expectedSecret) {
      return Response.json({ error: "Unauthorized webhook signature" }, { status: 401 });
    }
  }

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const transactions: HeliusEnhancedTransaction[] = Array.isArray(payload)
    ? (payload as HeliusEnhancedTransaction[])
    : [payload as HeliusEnhancedTransaction];

  const results: Array<{ signature: string; status: string; route?: RouteResult["route"] }> = [];

  for (const tx of transactions) {
    if (!tx?.signature) continue;

    const incomingEvents = parseHeliusEnhancedTransaction(tx, config);
    if (incomingEvents.length === 0) {
      continue;
    }

    // Atomic idempotency lock in SQLite
    const acquired = db.tryAcquireSignatureLock(tx.signature, "webhook");
    if (!acquired) {
      results.push({ signature: tx.signature, status: "DUPLICATE_IGNORED" });
      continue;
    }

    // Process the primary incoming transfer for this signature
    const enriched = await enrichTokenProgramAndDecimals(ctx, incomingEvents[0]);
    try {
      const routeResult = await routeIncomingTransfer(ctx, enriched);
      results.push({
        signature: tx.signature,
        status: "PROCESSED",
        route: routeResult.route,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      db.updateSignatureStatus(tx.signature, "FAILED", "UNKNOWN", errMsg);
      results.push({ signature: tx.signature, status: "ERROR" });
    }
  }

  return Response.json({ ok: true, processed: results.length, results });
}
