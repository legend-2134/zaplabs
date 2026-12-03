import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  type Keypair,
  type ParsedTransactionWithMeta,
  PublicKey,
  type TokenBalance,
} from "@solana/web3.js";
import { WSOL_MINT_STR, type AppConfig } from "../config";
import {
  isNativeSolEscapeTrigger,
  routeIncomingTransfer,
  type IncomingTransferEvent,
  type RouterContext,
} from "../engine/router";

interface MonitoredWallet {
  handle: string;
  keypair: Keypair;
  publicKey: PublicKey;
  address: string;
  isClaimOnly: boolean;
}

/**
 * Extracts an incoming SPL / Token-2022 transfer targeting `strategyWallet` from a
 * Solana `ParsedTransactionWithMeta` using exact `preTokenBalances` vs `postTokenBalances` diffs.
 */
export function extractIncomingTransferFromParsedTx(
  signature: string,
  parsedTx: ParsedTransactionWithMeta,
  strategyWallet: string,
  config: AppConfig
): IncomingTransferEvent | null {
  if (!parsedTx.meta || parsedTx.meta.err) {
    return null;
  }

  // Ignore transactions initiated/paid by any of our own monitored wallets
  // (e.g. Boomerang bounce-backs, Meteora removeLiquidity, Jupiter swaps, claimSwapFee, etc.)
  const feePayerKey = parsedTx.transaction.message.accountKeys[0];
  const feePayer =
    typeof feePayerKey === "string" ? feePayerKey : feePayerKey?.pubkey.toBase58();
  if (feePayer && config.monitoredWallets.has(feePayer)) {
    return null;
  }

  const preBalances = parsedTx.meta.preTokenBalances ?? [];
  const postBalances = parsedTx.meta.postTokenBalances ?? [];

  const preMap = new Map<string, TokenBalance>();
  for (const b of preBalances) {
    preMap.set(`${b.accountIndex}:${b.mint}`, b);
  }

  // Find a positive token balance delta owned by `strategyWallet`
  for (const post of postBalances) {
    if (post.owner !== strategyWallet) continue;
    const pre = preMap.get(`${post.accountIndex}:${post.mint}`);
    const preRaw = BigInt(pre?.uiTokenAmount.amount ?? "0");
    const postRaw = BigInt(post.uiTokenAmount.amount ?? "0");
    const delta = postRaw - preRaw;

    if (delta <= 0n) continue;

    // Identify the sender: look for the owner with a matching negative balance delta on the same mint
    let senderWallet: string | undefined;
    for (const preItem of preBalances) {
      if (preItem.mint !== post.mint || !preItem.owner || preItem.owner === strategyWallet) {
        continue;
      }
      const matchingPost = postBalances.find(
        (p) => p.accountIndex === preItem.accountIndex && p.mint === preItem.mint
      );
      const beforeAmt = BigInt(preItem.uiTokenAmount.amount ?? "0");
      const afterAmt = BigInt(matchingPost?.uiTokenAmount.amount ?? "0");
      if (beforeAmt > afterAmt) {
        senderWallet = preItem.owner;
        break;
      }
    }

    // Fallback to transaction fee payer
    if (!senderWallet) {
      senderWallet = feePayer;
    }

    if (!senderWallet || config.monitoredWallets.has(senderWallet)) {
      continue;
    }

    const programId =
      post.programId === TOKEN_2022_PROGRAM_ID.toBase58()
        ? TOKEN_2022_PROGRAM_ID.toBase58()
        : post.programId || TOKEN_PROGRAM_ID.toBase58();

    return {
      signature,
      source: "rpc_poller",
      senderWallet,
      destinationWallet: strategyWallet,
      mint: post.mint,
      rawAmount: delta,
      decimals: post.uiTokenAmount.decimals,
      tokenProgramId: programId,
      isNativeSol: false,
      timestamp: parsedTx.blockTime ? parsedTx.blockTime * 1000 : Date.now(),
    };
  }

  // Fallback: detect native SOL escape-hatch trigger (0.0005 - 0.01 SOL) sent to strategyWallet
  if (feePayer && !config.monitoredWallets.has(feePayer)) {
    const accountKeys = parsedTx.transaction.message.accountKeys;
    const destIdx = accountKeys.findIndex(
      (k) => (typeof k === "string" ? k : k.pubkey.toBase58()) === strategyWallet
    );
    if (destIdx >= 0) {
      const preSol = BigInt(parsedTx.meta.preBalances[destIdx] ?? 0);
      const postSol = BigInt(parsedTx.meta.postBalances[destIdx] ?? 0);
      const solDelta = postSol > preSol ? postSol - preSol : 0n;
      if (isNativeSolEscapeTrigger(solDelta)) {
        return {
          signature,
          source: "rpc_poller",
          senderWallet: feePayer,
          destinationWallet: strategyWallet,
          mint: WSOL_MINT_STR,
          rawAmount: solDelta,
          decimals: 9,
          tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
          isNativeSol: true,
          timestamp: parsedTx.blockTime ? parsedTx.blockTime * 1000 : Date.now(),
        };
      }
    }
  }

  return null;
}

/**
 * SECURITY: Builds a transfer event for `signature` purely from the on-chain transaction
 * (fetched from our own RPC), never from caller-supplied data. Used by the Helius webhook
 * so a forged webhook body can never invent senders, mints or amounts.
 */
export async function fetchVerifiedTransferEvent(
  ctx: RouterContext,
  signature: string,
  source: "webhook" | "rpc_poller"
): Promise<IncomingTransferEvent | null> {
  let parsedTx: ParsedTransactionWithMeta | null = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      parsedTx = await ctx.connection.getParsedTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (parsedTx) break;
    } catch {
      // retry
    }
    if (attempt < 4) await new Promise((r) => setTimeout(r, 600 * attempt));
  }
  if (!parsedTx) return null;

  for (const wallet of ctx.config.monitoredWallets.values()) {
    const event = extractIncomingTransferFromParsedTx(signature, parsedTx, wallet.address, ctx.config);
    if (event) {
      return { ...event, source };
    }
  }
  return null;
}

/**
 * Fallback WebSocket (`onLogs`) + periodic RPC poller (`getSignaturesForAddress`)
 * for local development without ngrok / public Helius webhooks.
 */
function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("429") || msg.toLowerCase().includes("too many requests");
}

export class RpcTransferPoller {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private wsSubIds: number[] = [];
  private isPolling = false;
  private consecutiveRateLimits = 0;
  private lastSeenSignatureByWallet = new Map<string, string>();
  private lastSeenSignatureByAta = new Map<string, string>();
  private lastBalanceByAta = new Map<string, bigint>();
  private inspectedSignatures = new Set<string>();
  private inFlightSignatures = new Set<string>();
  private initializedWallets = new Set<string>();

  constructor(private readonly ctx: RouterContext) {}

  private rememberInspectedSignature(signature: string): void {
    if (this.inspectedSignatures.size >= 5_000) {
      // Evict oldest insertion to keep memory strictly bounded
      const oldest = this.inspectedSignatures.values().next().value;
      if (oldest) this.inspectedSignatures.delete(oldest);
    }
    this.inspectedSignatures.add(signature);
  }

  public async start(): Promise<void> {
    const wallets = Array.from(this.ctx.config.monitoredWallets.values());
    console.log(
      `[rpc-poller] Starting fallback listener for ${wallets
        .map((s) => `${s.handle}(${s.address.slice(0, 6)}..)`)
        .join(", ")} every ${this.ctx.config.rpcPollerIntervalMs}ms`
    );

    // Seed baseline signatures so we don't replay ancient historical transactions on boot
    await this.seedInitialCursors(wallets);

    // Attach optional WebSocket log subscriptions for near-instant local pickup
    this.attachWebSocketListeners(wallets);

    this.stopped = false;
    this.scheduleNextPoll();
  }

  private scheduleNextPoll(): void {
    if (this.stopped) return;
    const baseMs = this.ctx.config.rpcPollerIntervalMs;
    const backoffFactor = Math.min(16, Math.pow(2, this.consecutiveRateLimits));
    const jitterMs = Math.floor(Math.random() * 400);
    const delayMs = Math.min(60_000, baseMs * backoffFactor + jitterMs);
    this.timer = setTimeout(async () => {
      await this.pollOnce();
      this.scheduleNextPoll();
    }, delayMs);
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const subId of this.wsSubIds) {
      try {
        await this.ctx.connection.removeOnLogsListener(subId);
      } catch {
        // Ignore cleanup errors
      }
    }
    this.wsSubIds = [];
  }

  private async seedInitialCursors(wallets: MonitoredWallet[]): Promise<void> {
    for (const wallet of wallets) {
      try {
        const sigs = await this.ctx.connection.getSignaturesForAddress(
          wallet.publicKey,
          { limit: 1 },
          "confirmed"
        );
        if (sigs[0]?.signature) {
          this.lastSeenSignatureByWallet.set(wallet.address, sigs[0].signature);
        }
        this.initializedWallets.add(wallet.address);
      } catch (err) {
        console.warn(
          `[rpc-poller] Could not seed cursor for ${wallet.handle}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  private attachWebSocketListeners(wallets: MonitoredWallet[]): void {
    for (const wallet of wallets) {
      try {
        const subId = this.ctx.connection.onLogs(
          wallet.publicKey,
          (logs) => {
            if (logs.err || !logs.signature) return;
            void this.inspectAndRouteSignature(logs.signature, wallet.address);
          },
          "confirmed"
        );
        this.wsSubIds.push(subId);
      } catch (err) {
        console.warn(
          `[rpc-poller] WebSocket onLogs unavailable for ${wallet.handle}; continuing with HTTP polling:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  public async pollOnce(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;
    let sawRateLimit = false;
    try {
      const wallets = Array.from(this.ctx.config.monitoredWallets.values());
      for (const wallet of wallets) {
        const rateLimited = await this.pollWallet(wallet);
        if (rateLimited) sawRateLimit = true;
      }
      if (sawRateLimit) {
        this.consecutiveRateLimits = Math.min(5, this.consecutiveRateLimits + 1);
        console.warn(
          `[rpc-poller] RPC 429 rate-limit detected — backing off (level=${this.consecutiveRateLimits})`
        );
      } else if (this.consecutiveRateLimits > 0) {
        this.consecutiveRateLimits = 0;
      }
    } finally {
      this.isPolling = false;
    }
  }

  private async pollWallet(strategy: MonitoredWallet): Promise<boolean> {
    try {
      // 1. Poll main wallet address (catches transfers that create an ATA or reference the owner wallet)
      const until = this.lastSeenSignatureByWallet.get(strategy.address);
      const signatures = await this.ctx.connection.getSignaturesForAddress(
        strategy.publicKey,
        { limit: 20, ...(until ? { until } : {}) },
        "confirmed"
      );

      if (signatures.length > 0) {
        this.lastSeenSignatureByWallet.set(strategy.address, signatures[0].signature);

        if (!this.initializedWallets.has(strategy.address)) {
          this.initializedWallets.add(strategy.address);
        } else {
          const ordered = [...signatures].reverse();
          for (const info of ordered) {
            if (info.err) continue;
            await this.inspectAndRouteSignature(info.signature, strategy.address);
          }
        }
      }

      // 2. Poll non-zero SPL & Token-2022 ATAs owned by this strategy wallet.
      // CRITICAL on Solana: transfers into an ALREADY-EXISTING ATA only reference the ATA pubkey
      // in accountKeys, NOT the owner's main wallet address!
      await this.pollNonZeroTokenAccounts(strategy);
      return false;
    } catch (err) {
      if (isRateLimitError(err)) {
        return true;
      }
      console.warn(
        `[rpc-poller] Poll failed for ${strategy.handle}:`,
        err instanceof Error ? err.message : String(err)
      );
      return false;
    }
  }

  private async pollNonZeroTokenAccounts(strategy: MonitoredWallet): Promise<void> {
    const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    for (const programId of programs) {
      let tokenAccounts;
      try {
        tokenAccounts = await this.ctx.connection.getParsedTokenAccountsByOwner(
          strategy.publicKey,
          { programId },
          "confirmed"
        );
      } catch {
        continue;
      }

      for (const item of tokenAccounts.value) {
        const ataKey = item.pubkey.toBase58();
        const info = item.account.data.parsed?.info as
          | { tokenAmount?: { amount?: string } }
          | undefined;
        const rawAmount = BigInt(info?.tokenAmount?.amount ?? "0");
        const prevAmount = this.lastBalanceByAta.get(ataKey);

        // Update tracked balance immediately
        this.lastBalanceByAta.set(ataKey, rawAmount);

        // Skip empty ATAs
        if (rawAmount <= 0n) continue;

        // Dust-loop guard: once an ATA has been baselined, ONLY fetch new signatures
        // when its balance strictly INCREASES (proving a fresh incoming transfer landed).
        // Static leftover swap dust (e.g. 0.000019 token) will NEVER trigger RPC calls or re-loops.
        if (prevAmount !== undefined && rawAmount <= prevAmount) {
          continue;
        }

        try {
          const until = this.lastSeenSignatureByAta.get(ataKey);
          const ataSigs = await this.ctx.connection.getSignaturesForAddress(
            item.pubkey,
            { limit: 5, ...(until ? { until } : {}) },
            "confirmed"
          );
          if (ataSigs.length > 0) {
            this.lastSeenSignatureByAta.set(ataKey, ataSigs[0].signature);
          }
          const ordered = [...ataSigs].reverse();
          for (const sigInfo of ordered) {
            if (sigInfo.err) continue;
            await this.inspectAndRouteSignature(sigInfo.signature, strategy.address);
          }
        } catch {
          // Ignore transient ATA sig lookup error; next tick will retry
        }
      }
    }
  }

  public async inspectAndRouteSignature(
    signature: string,
    strategyWallet: string
  ): Promise<void> {
    if (
      this.inspectedSignatures.has(signature) ||
      this.inFlightSignatures.has(signature) ||
      this.ctx.db.isSignatureProcessed(signature)
    ) {
      return;
    }
    this.inFlightSignatures.add(signature);

    try {
      let parsedTx: ParsedTransactionWithMeta | null = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          parsedTx = await this.ctx.connection.getParsedTransaction(signature, {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          });
          if (parsedTx) break;
        } catch (err) {
          if (attempt === 4) {
            console.warn(
              `[rpc-poller] Failed to fetch tx ${signature}:`,
              err instanceof Error ? err.message : String(err)
            );
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }

      if (!parsedTx) return;

      // Once parsed successfully, remember signature so self-paid/non-transfer txs are never re-fetched
      this.rememberInspectedSignature(signature);

      const event = extractIncomingTransferFromParsedTx(
        signature,
        parsedTx,
        strategyWallet,
        this.ctx.config
      );
      if (!event) return;

      const acquired = this.ctx.db.tryAcquireSignatureLock(signature, "rpc_poller");
      if (!acquired) return;

      // Confirm on-chain token program owner for accuracy (skip for native SOL escape triggers)
      if (!this.ctx.config.dryRun && !event.isNativeSol) {
        try {
          const mintAcc = await this.ctx.connection.getAccountInfo(
            new PublicKey(event.mint),
            "confirmed"
          );
          if (mintAcc) {
            event.tokenProgramId = mintAcc.owner.toBase58();
          }
        } catch {
          // Keep parsed program ID
        }
      }

      try {
        await routeIncomingTransfer(this.ctx, event);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.ctx.db.updateSignatureStatus(signature, "FAILED", "UNKNOWN", errMsg);
        console.error(`[rpc-poller] Routing error for ${signature}: ${errMsg}`);
      }
    } finally {
      this.inFlightSignatures.delete(signature);
    }
  }
}
