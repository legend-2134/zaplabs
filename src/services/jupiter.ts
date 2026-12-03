import {
  AddressLookupTableAccount,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import { WSOL_MINT_STR, type AppConfig } from "../config";

export interface JupiterQuoteResponse {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: "ExactIn" | "ExactOut";
  slippageBps: number;
  priceImpactPct: string;
  routePlan: unknown[];
  contextSlot?: number;
  timeTaken?: number;
}

export interface JupiterSwapResponse {
  swapTransaction: string;
  lastValidBlockHeight: number;
  prioritizationFeeLamports?: number;
}

interface RawInstructionPayload {
  programId: string;
  accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: string;
}

export interface JupiterSwapInstructionsResponse {
  tokenLedgerInstruction?: RawInstructionPayload | null;
  computeBudgetInstructions: RawInstructionPayload[];
  setupInstructions: RawInstructionPayload[];
  swapInstruction: RawInstructionPayload;
  cleanupInstruction?: RawInstructionPayload | null;
  addressLookupTableAddresses: string[];
}

export interface DeserializedSwapInstructions {
  computeBudgetInstructions: TransactionInstruction[];
  setupInstructions: TransactionInstruction[];
  swapInstruction: TransactionInstruction;
  cleanupInstruction: TransactionInstruction | null;
  addressLookupTableAddresses: PublicKey[];
}

export interface TokenMetadataInfo {
  mint: string;
  symbol: string;
  name: string;
  image: string | null;
  decimals: number;
}

export interface TokenValuationResult {
  mint: string;
  rawAmount: bigint;
  estimatedLamports: bigint;
  estimatedSol: number;
  quote: JupiterQuoteResponse;
}

export interface SwapExecutionResult {
  signature: string;
  inAmount: bigint;
  outAmount: bigint;
  quote: JupiterQuoteResponse;
}

function buildJupiterHeaders(config: AppConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (config.jupiterApiKey) {
    headers["x-api-key"] = config.jupiterApiKey;
  }
  return headers;
}

/**
 * Safely parses a Jupiter HTTP response, verifying status code and JSON content-type
 * so Cloudflare HTML error pages (e.g. HTTP 530/1016 or 403/429) produce a clear error
 * instead of an opaque JSON parse SyntaxError.
 */
async function parseJupiterJsonResponse<T>(
  response: Response,
  endpointLabel: string
): Promise<T> {
  const contentType = response.headers.get("content-type") ?? "";
  const rawBody = await response.text();
  const preview = rawBody.replace(/\s+/g, " ").trim().slice(0, 200);

  if (!response.ok) {
    const isHtml =
      contentType.toLowerCase().includes("text/html") ||
      rawBody.trimStart().startsWith("<");
    const hint = isHtml
      ? " (received HTML / Cloudflare error page — verify JUPITER_API_BASE_URL=https://api.jup.ag/swap/v1 and JUPITER_API_KEY)"
      : "";
    throw new Error(
      `Jupiter ${endpointLabel} failed with HTTP ${response.status}${hint}: ${preview}`
    );
  }

  if (!contentType.toLowerCase().includes("application/json")) {
    const trimmed = rawBody.trimStart();
    if (trimmed.startsWith("<") || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
      throw new Error(
        `Jupiter ${endpointLabel} returned non-JSON response (HTTP ${response.status}, content-type="${contentType || "unknown"}"): ${preview}`
      );
    }
  }

  try {
    return JSON.parse(rawBody) as T;
  } catch (err) {
    throw new Error(
      `Jupiter ${endpointLabel} returned invalid JSON (HTTP ${response.status}): ${
        err instanceof Error ? err.message : String(err)
      } | body="${preview}"`
    );
  }
}

function deserializeInstruction(ix: RawInstructionPayload): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.accounts.map((acc) => ({
      pubkey: new PublicKey(acc.pubkey),
      isSigner: acc.isSigner,
      isWritable: acc.isWritable,
    })),
    data: Buffer.from(ix.data, "base64"),
  });
}

/**
 * Fetches a Jupiter v6 quote.
 */
export async function getJupiterQuote(
  config: AppConfig,
  params: {
    inputMint: string;
    outputMint: string;
    amount: bigint;
    slippageBps?: number;
    swapMode?: "ExactIn" | "ExactOut";
    onlyDirectRoutes?: boolean;
    maxAccounts?: number;
  }
): Promise<JupiterQuoteResponse> {
  if (params.amount <= 0n) {
    throw new Error("Jupiter quote amount must be > 0");
  }

  const url = new URL(`${config.jupiterApiBaseUrl}/quote`);
  url.searchParams.set("inputMint", params.inputMint);
  url.searchParams.set("outputMint", params.outputMint);
  url.searchParams.set("amount", params.amount.toString());
  url.searchParams.set("slippageBps", String(params.slippageBps ?? config.slippageBps));
  if (params.swapMode) {
    url.searchParams.set("swapMode", params.swapMode);
  }
  if (params.onlyDirectRoutes) {
    url.searchParams.set("onlyDirectRoutes", "true");
  }
  if (params.maxAccounts) {
    url.searchParams.set("maxAccounts", String(params.maxAccounts));
  }

  const response = await fetch(url.toString(), {
    headers: buildJupiterHeaders(config),
  });

  return parseJupiterJsonResponse<JupiterQuoteResponse>(response, "GET /quote");
}

/**
 * Values an incoming SPL / Token-2022 token deposit in SOL using Jupiter v6 Quote API.
 */
export async function getTokenSolValuation(
  config: AppConfig,
  tokenMint: string,
  rawAmount: bigint
): Promise<TokenValuationResult> {
  if (tokenMint === WSOL_MINT_STR) {
    return {
      mint: tokenMint,
      rawAmount,
      estimatedLamports: rawAmount,
      estimatedSol: Number(rawAmount) / LAMPORTS_PER_SOL,
      quote: {
        inputMint: WSOL_MINT_STR,
        inAmount: rawAmount.toString(),
        outputMint: WSOL_MINT_STR,
        outAmount: rawAmount.toString(),
        otherAmountThreshold: rawAmount.toString(),
        swapMode: "ExactIn",
        slippageBps: 0,
        priceImpactPct: "0",
        routePlan: [],
      },
    };
  }

  const quote = await getJupiterQuote(config, {
    inputMint: tokenMint,
    outputMint: WSOL_MINT_STR,
    amount: rawAmount,
    slippageBps: config.slippageBps,
    swapMode: "ExactIn",
  });

  const estimatedLamports = BigInt(quote.outAmount);
  return {
    mint: tokenMint,
    rawAmount,
    estimatedLamports,
    estimatedSol: Number(estimatedLamports) / LAMPORTS_PER_SOL,
    quote,
  };
}

/**
 * Computes the token raw amount to swap for a target SOL output (e.g. 0.065 SOL rent skim).
 * Attempts Jupiter `ExactOut` first; if the underlying AMM route does not support `ExactOut`,
 * falls back to computing a conservative `ExactIn` amount using the known total valuation.
 */
export async function getQuoteForTargetSolOut(
  config: AppConfig,
  params: {
    inputMint: string;
    targetSolLamports: bigint;
    totalTokenAmount: bigint;
    totalEstimatedSolLamports: bigint;
  }
): Promise<JupiterQuoteResponse> {
  try {
    return await getJupiterQuote(config, {
      inputMint: params.inputMint,
      outputMint: WSOL_MINT_STR,
      amount: params.targetSolLamports,
      slippageBps: config.slippageBps,
      swapMode: "ExactOut",
    });
  } catch (err) {
    console.warn(
      `[jupiter] ExactOut quote unavailable for ${params.inputMint}, falling back to ExactIn estimate:`,
      err instanceof Error ? err.message : String(err)
    );
  }

  if (params.totalEstimatedSolLamports <= 0n) {
    throw new Error("Cannot estimate ExactIn rent skim: totalEstimatedSolLamports <= 0");
  }

  // Add a 2% safety buffer so slippage still clears the rent target
  const estimatedTokenIn =
    (params.totalTokenAmount * params.targetSolLamports * 102n) /
    (params.totalEstimatedSolLamports * 100n);

  const clampedTokenIn =
    estimatedTokenIn >= params.totalTokenAmount
      ? params.totalTokenAmount / 2n
      : estimatedTokenIn > 0n
        ? estimatedTokenIn
        : 1n;

  return getJupiterQuote(config, {
    inputMint: params.inputMint,
    outputMint: WSOL_MINT_STR,
    amount: clampedTokenIn,
    slippageBps: config.slippageBps,
    swapMode: "ExactIn",
  });
}

/**
 * Calls Jupiter v6 `/swap` endpoint to get a ready-to-sign VersionedTransaction.
 */
export async function buildJupiterSwapTransaction(
  config: AppConfig,
  params: {
    quote: JupiterQuoteResponse;
    userPublicKey: PublicKey;
    wrapAndUnwrapSol?: boolean;
  }
): Promise<{ transaction: VersionedTransaction; lastValidBlockHeight: number }> {
  const response = await fetch(`${config.jupiterApiBaseUrl}/swap`, {
    method: "POST",
    headers: buildJupiterHeaders(config),
    body: JSON.stringify({
      quoteResponse: params.quote,
      userPublicKey: params.userPublicKey.toBase58(),
      wrapAndUnwrapSol: params.wrapAndUnwrapSol ?? true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: "auto",
    }),
  });

  const data = await parseJupiterJsonResponse<JupiterSwapResponse>(response, "POST /swap");
  const txBuf = Buffer.from(data.swapTransaction, "base64");
  const transaction = VersionedTransaction.deserialize(txBuf);
  return {
    transaction,
    lastValidBlockHeight: data.lastValidBlockHeight,
  };
}

/**
 * Calls Jupiter v6 `/swap-instructions` to retrieve granular TransactionInstructions
 * for custom transaction composition.
 */
export async function buildJupiterSwapInstructions(
  config: AppConfig,
  params: {
    quote: JupiterQuoteResponse;
    userPublicKey: PublicKey;
    wrapAndUnwrapSol?: boolean;
  }
): Promise<DeserializedSwapInstructions> {
  const response = await fetch(`${config.jupiterApiBaseUrl}/swap-instructions`, {
    method: "POST",
    headers: buildJupiterHeaders(config),
    body: JSON.stringify({
      quoteResponse: params.quote,
      userPublicKey: params.userPublicKey.toBase58(),
      wrapAndUnwrapSol: params.wrapAndUnwrapSol ?? true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: "auto",
    }),
  });

  const data = await parseJupiterJsonResponse<JupiterSwapInstructionsResponse>(
    response,
    "POST /swap-instructions"
  );
  return {
    computeBudgetInstructions: data.computeBudgetInstructions.map(deserializeInstruction),
    setupInstructions: data.setupInstructions.map(deserializeInstruction),
    swapInstruction: deserializeInstruction(data.swapInstruction),
    cleanupInstruction: data.cleanupInstruction
      ? deserializeInstruction(data.cleanupInstruction)
      : null,
    addressLookupTableAddresses: data.addressLookupTableAddresses.map(
      (addr) => new PublicKey(addr)
    ),
  };
}

export async function loadAddressLookupTables(
  connection: Connection,
  addresses: PublicKey[]
): Promise<AddressLookupTableAccount[]> {
  if (addresses.length === 0) return [];
  const accounts = await connection.getMultipleAccountsInfo(addresses);
  const tables: AddressLookupTableAccount[] = [];
  for (let i = 0; i < addresses.length; i++) {
    const info = accounts[i];
    if (info) {
      tables.push(
        new AddressLookupTableAccount({
          key: addresses[i],
          state: AddressLookupTableAccount.deserialize(info.data),
        })
      );
    }
  }
  return tables;
}

/**
 * Executes a Jupiter v6 swap on-chain (or simulates it when `config.dryRun` is enabled).
 */
export async function executeJupiterSwap(
  connection: Connection,
  config: AppConfig,
  params: {
    quote: JupiterQuoteResponse;
    signer: Keypair;
    wrapAndUnwrapSol?: boolean;
    maxRetries?: number;
  }
): Promise<SwapExecutionResult> {
  if (config.dryRun) {
    const simSig = `DRYRUN_SWAP_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[jupiter][DRY_RUN] Swap ${params.quote.inAmount} ${params.quote.inputMint} -> ${params.quote.outAmount} ${params.quote.outputMint} (${simSig})`
    );
    return {
      signature: simSig,
      inAmount: BigInt(params.quote.inAmount),
      outAmount: BigInt(params.quote.outAmount),
      quote: params.quote,
    };
  }

  const maxRetries = params.maxRetries ?? 3;
  let lastError: unknown;
  let activeQuote = params.quote;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Refresh quote on retry so stale routes / oversized txs don't keep failing
      if (attempt > 1) {
        activeQuote = await getJupiterQuote(config, {
          inputMint: params.quote.inputMint,
          outputMint: params.quote.outputMint,
          amount: BigInt(
            params.quote.swapMode === "ExactOut" ? params.quote.outAmount : params.quote.inAmount
          ),
          slippageBps: Math.min(1000, (params.quote.slippageBps || config.slippageBps) + 100 * (attempt - 1)),
          swapMode: params.quote.swapMode,
          maxAccounts: attempt === 2 ? 36 : 24,
        });
      }

      const { transaction, lastValidBlockHeight } = await buildJupiterSwapTransaction(config, {
        quote: activeQuote,
        userPublicKey: params.signer.publicKey,
        wrapAndUnwrapSol: params.wrapAndUnwrapSol ?? true,
      });

      transaction.sign([params.signer]);
      const rawTx = transaction.serialize();
      const signature = await connection.sendRawTransaction(rawTx, {
        skipPreflight: false,
        maxRetries: 3,
      });

      const latestBlockhash = await connection.getLatestBlockhash("confirmed");
      const confirmation = await connection.confirmTransaction(
        {
          signature,
          blockhash: latestBlockhash.blockhash,
          lastValidBlockHeight: Math.min(
            lastValidBlockHeight,
            latestBlockhash.lastValidBlockHeight
          ),
        },
        "confirmed"
      );

      // CRITICAL: confirmTransaction resolves even when the tx failed on-chain!
      if (confirmation.value.err) {
        throw new Error(
          `Transaction ${signature} failed on-chain: ${JSON.stringify(confirmation.value.err)}`
        );
      }

      return {
        signature,
        inAmount: BigInt(activeQuote.inAmount),
        outAmount: BigInt(activeQuote.outAmount),
        quote: activeQuote,
      };
    } catch (err) {
      lastError = err;
      console.warn(
        `[jupiter] Swap attempt ${attempt}/${maxRetries} failed:`,
        err instanceof Error ? err.message : String(err)
      );
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
  }

  throw new Error(
    `Jupiter swap failed after ${maxRetries} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}

/**
 * Resolves underlying token symbol, name, image, and decimals for Receipt Token metadata inheritance.
 * Uses Helius DAS `getAsset` if available, falling back to Jupiter Token API / on-chain parsed mint info.
 */
export async function fetchTokenMetadata(
  connection: Connection,
  config: AppConfig,
  mintAddress: string,
  fallbackDecimals = 6
): Promise<TokenMetadataInfo> {
  const shortMint = `${mintAddress.slice(0, 4)}..${mintAddress.slice(-4)}`;
  const fallback: TokenMetadataInfo = {
    mint: mintAddress,
    symbol: shortMint.toUpperCase(),
    name: `Token ${shortMint}`,
    image: null,
    decimals: fallbackDecimals,
  };

  // 1. Try Helius DAS getAsset if Helius RPC / API key is present
  const dasUrl = config.heliusApiKey
    ? `https://mainnet.helius-rpc.com/?api-key=${config.heliusApiKey}`
    : config.solanaRpcUrl.includes("helius")
      ? config.solanaRpcUrl
      : null;

  if (dasUrl) {
    try {
      const res = await fetch(dasUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "pump-zap-lp-meta",
          method: "getAsset",
          params: { id: mintAddress },
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          result?: {
            content?: {
              metadata?: { symbol?: string; name?: string };
              links?: { image?: string };
              files?: Array<{ uri?: string }>;
            };
            token_info?: { decimals?: number; symbol?: string };
          };
        };
        const asset = json.result;
        if (asset) {
          const symbol = (
            asset.content?.metadata?.symbol ||
            asset.token_info?.symbol ||
            fallback.symbol
          )
            .replace(/^\$/, "")
            .trim();
          const name = (asset.content?.metadata?.name || symbol || fallback.name).trim();
          const image =
            asset.content?.links?.image || asset.content?.files?.[0]?.uri || null;
          const decimals = asset.token_info?.decimals ?? fallbackDecimals;
          return { mint: mintAddress, symbol, name, image, decimals };
        }
      }
    } catch {
      // Fall through to public token API
    }
  }

  // 2. Fallback to Jupiter Token API (with x-api-key header when configured)
  try {
    const res = await fetch(`https://tokens.jup.ag/token/${mintAddress}`, {
      headers: buildJupiterHeaders(config),
    });
    if (res.ok && (res.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
      const token = (await res.json()) as {
        symbol?: string;
        name?: string;
        logoURI?: string;
        decimals?: number;
      };
      if (token.symbol) {
        return {
          mint: mintAddress,
          symbol: token.symbol.replace(/^\$/, "").trim(),
          name: (token.name || token.symbol).trim(),
          image: token.logoURI || null,
          decimals: token.decimals ?? fallbackDecimals,
        };
      }
    }
  } catch {
    // Fall through to on-chain mint account
  }

  // 3. On-chain decimals fallback
  try {
    const parsed = await connection.getParsedAccountInfo(new PublicKey(mintAddress));
    const parsedData = parsed.value?.data;
    if (parsedData && "parsed" in parsedData && parsedData.parsed?.info?.decimals != null) {
      fallback.decimals = Number(parsedData.parsed.info.decimals);
    }
  } catch {
    // Keep fallback decimals
  }

  return fallback;
}
