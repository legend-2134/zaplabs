import { describe, expect, test, afterEach } from "bun:test";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import bs58 from "bs58";
import {
  APPROX_METEORA_POSITION_RENT_LAMPORTS,
  METEORA_MAX_POSITION_V2_BINS,
  WSOL_MINT_STR,
  calculateBoomerangCarveOutRaw,
  calculateEntryFeeAndRentLamports,
  calculateExitPayoutMath,
  loadConfig,
  normalizeStrategyName,
} from "../src/config";
import { ZapDatabase } from "../src/db/schema";
import {
  classifyBookmarkTransfer,
  isNativeSolEscapeTrigger,
  routeIncomingTransfer,
  withWalletsMutex,
} from "../src/engine/router";
import { createAppServer } from "../src/index";
import { parseHeliusEnhancedTransaction } from "../src/listeners/heliusWebhook";
import { getJupiterQuote } from "../src/services/jupiter";
import {
  computeStrategyBinRange,
  isPositionFilledToSol,
  selectBestDlmmPool,
} from "../src/services/meteora";
import {
  PUMP_BONDING_CURVE_DISCRIMINATOR,
  PUMP_INITIAL_REAL_TOKEN_RESERVES,
  parseBondingCurveAccountData,
} from "../src/services/pumpCurve";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createTestConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    DRY_RUN: "true",
    ALLOW_EPHEMERAL_WALLETS: "true",
    SQLITE_DB_PATH: ":memory:",
    PORT: "0",
    PUBLIC_BASE_URL: "https://zap.example.com",
    ...overrides,
  });
}

function mockApis(params: {
  tokenMint: string;
  poolAddress: string;
  /** Lamports per 1 raw unit numerator/denominator to simulate 50x pump or -99% dump! */
  priceMultiplier?: number;
}) {
  const mult = params.priceMultiplier ?? 1;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (url.includes("/quote")) {
      const u = new URL(url);
      const swapMode = u.searchParams.get("swapMode") ?? "ExactIn";
      const amount = BigInt(u.searchParams.get("amount") ?? "0");
      if (swapMode === "ExactOut") {
        const inAmt = BigInt(Math.max(1, Math.round(Number(amount) / mult)));
        return Response.json({
          inputMint: params.tokenMint,
          inAmount: inAmt.toString(),
          outputMint: WSOL_MINT_STR,
          outAmount: amount.toString(),
          otherAmountThreshold: ((inAmt * 102n) / 100n).toString(),
          swapMode: "ExactOut",
          slippageBps: 200,
          priceImpactPct: "0.01",
          routePlan: [],
        });
      }
      // Base rate: 1,000,000,000 raw = 1 SOL * priceMultiplier
      const outAmt = BigInt(Math.max(1, Math.round(Number(amount) * mult)));
      return Response.json({
        inputMint: params.tokenMint,
        inAmount: amount.toString(),
        outputMint: WSOL_MINT_STR,
        outAmount: outAmt.toString(),
        otherAmountThreshold: ((outAmt * 98n) / 100n).toString(),
        swapMode: "ExactIn",
        slippageBps: 200,
        priceImpactPct: "0.02",
        routePlan: [],
      });
    }

    if (url.includes("meteora.ag/pools")) {
      return Response.json({
        data: [
          {
            address: params.poolAddress,
            name: "PUMPCOIN-SOL",
            mint_x: params.tokenMint,
            mint_y: WSOL_MINT_STR,
            bin_step: 100,
            base_fee_percentage: 0.25,
            liquidity: 250000,
            trade_volume_24h: 1200000,
          },
        ],
      });
    }

    if (url.includes("tokens.jup.ag/token/")) {
      return Response.json({
        symbol: "PUMPX",
        name: "PumpX Coin",
        logoURI: "https://cdn.example.com/pumpx.png",
        decimals: 6,
      });
    }

    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("Meteora DLMM bin range math & trench pool selection", () => {
  const config = createTestConfig();

  test("BALANCED, UPONLY, and WICK strictly fit within <= 69 PositionV2 bins across binSteps 20, 50, 80, 100, 125", () => {
    for (const binStep of [20, 50, 80, 100, 125]) {
      for (const isTokenX of [true, false]) {
        for (const strategy of Object.values(config.strategies)) {
          const range = computeStrategyBinRange({
            strategy,
            activeBinId: 500,
            binStep,
            isTokenX,
          });
          expect(range.binCount).toBeLessThanOrEqual(METEORA_MAX_POSITION_V2_BINS);
          expect(range.binCount).toBeGreaterThanOrEqual(3);
          expect(range.maxBinId).toBeGreaterThan(range.minBinId);

          if (strategy.name === "UPONLY") {
            if (isTokenX) {
              expect(range.minBinId).toBe(501);
              expect(range.singleSidedX).toBe(true);
            } else {
              expect(range.maxBinId).toBe(499);
              expect(range.singleSidedX).toBe(false);
            }
          } else {
            expect(range.minBinId).toBeLessThan(500);
            expect(range.maxBinId).toBeGreaterThan(500);
          }
        }
      }
    }
  });

  test("BALANCED (~24 down / ~44 up), UPONLY (68 BidAsk), and WICK (~45 down / ~23 up) on binStep=100", () => {
    const bal = computeStrategyBinRange({
      strategy: config.strategies.BALANCED,
      activeBinId: 1000,
      binStep: 100,
      isTokenX: true,
    });
    expect(bal.minBinId).toBe(976); // 24 down
    expect(bal.maxBinId).toBe(1044); // 44 up
    expect(bal.binCount).toBe(69);

    const uponly = computeStrategyBinRange({
      strategy: config.strategies.UPONLY,
      activeBinId: 1000,
      binStep: 100,
      isTokenX: true,
    });
    expect(uponly.minBinId).toBe(1001);
    expect(uponly.maxBinId).toBe(1068);
    expect(uponly.binCount).toBe(68);
    expect(uponly.strategyType).toBe(2); // StrategyType.BidAsk
    expect(uponly.singleSidedX).toBe(true);

    const wick = computeStrategyBinRange({
      strategy: config.strategies.WICK,
      activeBinId: 1000,
      binStep: 100,
      isTokenX: true,
    });
    expect(wick.minBinId).toBe(955); // 45 down
    expect(wick.maxBinId).toBe(1023); // 23 up
    expect(wick.binCount).toBe(69);
    expect(wick.strategyType).toBe(2); // StrategyType.BidAsk

    expect(normalizeStrategyName("TIGHT")).toBe("WICK");
    expect(normalizeStrategyName("WICK")).toBe("WICK");
  });

  test("selectBestDlmmPool prefers binStep >= 80 unless narrower pool has > 5x TVL/volume", () => {
    const widePool = {
      address: "WIDE100",
      name: "MEME-SOL",
      mintX: "M",
      mintY: WSOL_MINT_STR,
      binStep: 100,
      baseFeePercentage: 1,
      liquidityUsd: 50_000,
      volume24hUsd: 50_000,
      isTokenX: true,
    };
    const narrow3x = {
      ...widePool,
      address: "NARROW20_3X",
      binStep: 20,
      liquidityUsd: 150_000,
      volume24hUsd: 150_000,
    };
    const narrow6x = {
      ...widePool,
      address: "NARROW50_6X",
      binStep: 50,
      liquidityUsd: 320_000,
      volume24hUsd: 320_000,
    };

    expect(selectBestDlmmPool([narrow3x, widePool])?.address).toBe("WIDE100");
    expect(selectBestDlmmPool([narrow6x, widePool])?.address).toBe("NARROW50_6X");
  });

  test("isPositionFilledToSol detects upper bin break for TOKEN/WSOL and lower break for WSOL/TOKEN", () => {
    expect(
      isPositionFilledToSol({ activeBinId: 1266, lowerBinId: 1201, upperBinId: 1265, isTokenX: true })
    ).toBe(true);
    expect(
      isPositionFilledToSol({ activeBinId: 1265, lowerBinId: 1201, upperBinId: 1265, isTokenX: true })
    ).toBe(false);
    expect(
      isPositionFilledToSol({ activeBinId: 1134, lowerBinId: 1135, upperBinId: 1199, isTokenX: false })
    ).toBe(true);
  });
});

describe("Boomerang carve-out, price-invariant classification, and fee/rent math", () => {
  test("calculateBoomerangCarveOutRaw carves ~0.008 SOL capped at 4%", () => {
    // 1.0 SOL deposit -> 0.008 SOL = 0.8% (< 4% cap)
    const oneSolCarve = calculateBoomerangCarveOutRaw({
      totalTokenRaw: 1_000_000_000n,
      estimatedDepositLamports: BigInt(LAMPORTS_PER_SOL),
      carveOutSolLamports: 8_000_000n,
      maxPctBps: 400,
    });
    expect(oneSolCarve).toBe(8_000_000n);

    // 0.15 SOL hypothetical deposit -> 0.008 SOL would be 5.33%, capped at 4% = 40,000,000 raw
    const cappedCarve = calculateBoomerangCarveOutRaw({
      totalTokenRaw: 1_000_000_000n,
      estimatedDepositLamports: 150_000_000n,
      carveOutSolLamports: 8_000_000n,
      maxPctBps: 400,
    });
    expect(cappedCarve).toBe(40_000_000n);
  });

  test("classifyBookmarkTransfer enforces exact raw-unit thresholds", () => {
    const bm = 10_000_000n;
    expect(classifyBookmarkTransfer(5_000_000n, bm)).toBe("FEE_HARVEST"); // 50%
    expect(classifyBookmarkTransfer(8_499_999n, bm)).toBe("FEE_HARVEST"); // 84.99%
    expect(classifyBookmarkTransfer(8_500_000n, bm)).toBe("FULL_EXIT"); // 85%
    expect(classifyBookmarkTransfer(10_000_000n, bm)).toBe("FULL_EXIT"); // 100% (Max)
    expect(classifyBookmarkTransfer(11_000_000n, bm)).toBe("FULL_EXIT"); // 110%
    expect(classifyBookmarkTransfer(12_000_000n, bm)).toBe("AMBIGUOUS"); // 120%
    expect(classifyBookmarkTransfer(15_000_001n, bm)).toBe("NEW_ENTRY_CANDIDATE"); // >150%
  });

  test("isNativeSolEscapeTrigger matches 0.0005 SOL to 0.01 SOL", () => {
    expect(isNativeSolEscapeTrigger(499_999n)).toBe(false);
    expect(isNativeSolEscapeTrigger(500_000n)).toBe(true);
    expect(isNativeSolEscapeTrigger(1_000_000n)).toBe(true); // 0.001 SOL
    expect(isNativeSolEscapeTrigger(10_000_000n)).toBe(true);
    expect(isNativeSolEscapeTrigger(10_000_001n)).toBe(false);
  });

  test("calculateEntryFeeAndRentLamports combines 0.5% deposit fee with 0.065 SOL rent skim", () => {
    const rentSkim = BigInt(Math.round(0.065 * LAMPORTS_PER_SOL));
    const micro = calculateEntryFeeAndRentLamports({
      estimatedDepositLamports: BigInt(Math.round(0.3 * LAMPORTS_PER_SOL)),
      rentSkimLamports: rentSkim,
      entryFeeBps: 50,
    });
    expect(micro.entryFeeLamports).toBe(1_500_000n);
    expect(micro.totalUpfrontSolTargetLamports).toBe(66_500_000n);
  });

  test("calculateExitPayoutMath respects REFUND_POSITION_RENT_TO_USER toggle and 1% protocol fee", () => {
    const withdrawn = BigInt(2 * LAMPORTS_PER_SOL);
    const rent = BigInt(APPROX_METEORA_POSITION_RENT_LAMPORTS);

    const refunded = calculateExitPayoutMath({
      withdrawnSolLamports: withdrawn,
      recoveredRentLamports: rent,
      isFullExit: true,
      refundPositionRentToUser: true,
      protocolFeeBps: 100,
    });
    expect(refunded.rentIncludedLamports).toBe(rent);
    expect(refunded.protocolFeeLamports).toBe((withdrawn + rent) / 100n);

    const retained = calculateExitPayoutMath({
      withdrawnSolLamports: withdrawn,
      recoveredRentLamports: rent,
      isFullExit: true,
      refundPositionRentToUser: false,
      protocolFeeBps: 100,
    });
    expect(retained.rentIncludedLamports).toBe(0n);
    expect(retained.protocolFeeLamports).toBe(withdrawn / 100n);
  });
});

describe("Pump.fun bonding curve binary parser", () => {
  function encodeBondingCurve(realTokenReserves: bigint, realSolReserves: bigint, complete: boolean) {
    const buf = Buffer.alloc(49);
    PUMP_BONDING_CURVE_DISCRIMINATOR.copy(buf, 0);
    buf.writeBigUInt64LE(1_073_000_000_000_000n, 8);
    buf.writeBigUInt64LE(30_000_000_000n, 16);
    buf.writeBigUInt64LE(realTokenReserves, 24);
    buf.writeBigUInt64LE(realSolReserves, 32);
    buf.writeBigUInt64LE(1_000_000_000_000_000n, 40);
    buf.writeUInt8(complete ? 1 : 0, 48);
    return buf;
  }

  test("accurately computes ungraduated 96% curve completion and graduated 100% state", () => {
    const pda = Keypair.generate().publicKey;
    const remaining4Pct = (PUMP_INITIAL_REAL_TOKEN_RESERVES * 4n) / 100n;
    const nearGrad = parseBondingCurveAccountData(
      encodeBondingCurve(remaining4Pct, 81_000_000_000n, false),
      pda
    );
    expect(nearGrad.isUngraduatedPumpToken).toBe(true);
    expect(nearGrad.completionPct).toBeGreaterThanOrEqual(95);

    const graduated = parseBondingCurveAccountData(
      encodeBondingCurve(0n, 85_000_000_000n, true),
      pda
    );
    expect(graduated.complete).toBe(true);
    expect(graduated.isUngraduatedPumpToken).toBe(false);
    expect(graduated.completionPct).toBe(100);
  });
});

describe("Jupiter Swap v1 endpoint, x-api-key header, and Cloudflare HTML guard", () => {
  test("defaults to https://api.jup.ag/swap/v1 and passes x-api-key header", async () => {
    const config = createTestConfig({ JUPITER_API_KEY: "test-jup-key-123" });
    expect(config.jupiterApiBaseUrl).toBe("https://api.jup.ag/swap/v1");

    let capturedUrl = "";
    let capturedApiKey = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers = new Headers(init?.headers);
      capturedApiKey = headers.get("x-api-key") ?? "";
      return Response.json({
        inputMint: WSOL_MINT_STR,
        inAmount: "1000000",
        outputMint: WSOL_MINT_STR,
        outAmount: "1000000",
        otherAmountThreshold: "980000",
        swapMode: "ExactIn",
        slippageBps: 200,
        priceImpactPct: "0",
        routePlan: [],
      });
    }) as unknown as typeof fetch;

    await getJupiterQuote(config, {
      inputMint: WSOL_MINT_STR,
      outputMint: WSOL_MINT_STR,
      amount: 1_000_000n,
    });

    expect(capturedUrl.startsWith("https://api.jup.ag/swap/v1/quote?")).toBe(true);
    expect(capturedApiKey).toBe("test-jup-key-123");
  });

  test("throws clean descriptive error on Cloudflare 530 HTML response", async () => {
    const config = createTestConfig();
    globalThis.fetch = (async () =>
      new Response("<!DOCTYPE html><html><title>Error 530</title><body>Cloudflare 1016</body></html>", {
        status: 530,
        headers: { "content-type": "text/html; charset=UTF-8" },
      })) as unknown as typeof fetch;

    await expect(
      getJupiterQuote(config, {
        inputMint: WSOL_MINT_STR,
        outputMint: WSOL_MINT_STR,
        amount: 1_000_000n,
      })
    ).rejects.toThrow(/HTTP 530.*Cloudflare error page/);
  });
});

describe("Boomerang Bookmark End-to-End Scenarios (50x Pump, -99% Rug, 50% Claim, @claimlp, SOL Escape)", () => {
  test("Bookmark Max exit STILL triggers Full Exit when token pumps 50x (worth 0.40 SOL > 0.25 SOL!)", async () => {
    const config = createTestConfig();
    const db = new ZapDatabase(":memory:");
    const connection = new Connection("http://127.0.0.1:8899", "confirmed");
    const senderWallet = Keypair.generate().publicKey.toBase58();
    const tokenMint = Keypair.generate().publicKey.toBase58();
    const poolAddress = Keypair.generate().publicKey.toBase58();

    // Entry at 1x price: 1,000,000,000 raw = 1.0 SOL -> boomerang = 8,000,000 raw (0.008 SOL)
    mockApis({ tokenMint, poolAddress, priceMultiplier: 1 });
    db.tryAcquireSignatureLock("SIG_PUMP50X_ENTRY", "webhook");
    const entryRoute = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_PUMP50X_ENTRY",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 1_000_000_000n,
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    expect(entryRoute.route).toBe("ENTRY");
    if (entryRoute.route !== "ENTRY" || !entryRoute.result.position) throw new Error("Expected open");
    const pos = entryRoute.result.position;
    expect(pos.boomerang_raw_amount).toBe("8000000");

    // Token PUMPS 50x! The 8,000,000 raw bookmark is now worth 0.40 SOL (> 0.25 SOL!)
    mockApis({ tokenMint, poolAddress, priceMultiplier: 50 });

    // User taps MAX (sends 8,000,000 raw) -> MUST STILL FULL EXIT, NOT open a new LP!
    db.tryAcquireSignatureLock("SIG_PUMP50X_MAX_EXIT", "webhook");
    const exitRoute = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_PUMP50X_MAX_EXIT",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 8_000_000n,
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    expect(exitRoute.route).toBe("EXIT");
    expect(db.getPositionByReceiptMint(pos.receipt_mint)?.status).toBe("CLOSED");
    expect(db.getOpenPositions().length).toBe(0);
    db.close();
  });

  test("Bookmark Max exit STILL triggers Full Exit when token dumps -99% (worth 0.00008 SOL!)", async () => {
    const config = createTestConfig();
    const db = new ZapDatabase(":memory:");
    const connection = new Connection("http://127.0.0.1:8899", "confirmed");
    const senderWallet = Keypair.generate().publicKey.toBase58();
    const tokenMint = Keypair.generate().publicKey.toBase58();
    const poolAddress = Keypair.generate().publicKey.toBase58();

    mockApis({ tokenMint, poolAddress, priceMultiplier: 1 });
    db.tryAcquireSignatureLock("SIG_RUG99_ENTRY", "webhook");
    const entryRoute = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_RUG99_ENTRY",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 1_000_000_000n,
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    if (entryRoute.route !== "ENTRY" || !entryRoute.result.position) throw new Error("Expected open");
    const pos = entryRoute.result.position;

    // Token DUMPS -99% (0.01x)! Bookmark is worth 0.00008 SOL, well below dust threshold
    mockApis({ tokenMint, poolAddress, priceMultiplier: 0.01 });

    // User taps MAX (sends 8,000,000 raw, or even 90% = 7,200,000 raw) -> MUST STILL FULL EXIT!
    db.tryAcquireSignatureLock("SIG_RUG99_MAX_EXIT", "webhook");
    const exitRoute = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_RUG99_MAX_EXIT",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.UPONLY.address, // Cross-wallet works too!
        mint: tokenMint,
        rawAmount: 7_200_000n, // 90% of 8,000,000
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    expect(exitRoute.route).toBe("EXIT");
    expect(db.getPositionByReceiptMint(pos.receipt_mint)?.status).toBe("CLOSED");
    db.close();
  });

  test("Tap 50% claims fees + bounces bookmark back; @claimlp Max also claims fees; SOL 0.001 triggers escape hatch", async () => {
    const claimKp = Keypair.generate();
    const config = createTestConfig({
      WALLET_CLAIM_PRIVATE_KEY: bs58.encode(claimKp.secretKey),
    });
    const db = new ZapDatabase(":memory:");
    const connection = new Connection("http://127.0.0.1:8899", "confirmed");
    const senderWallet = Keypair.generate().publicKey.toBase58();
    const tokenMint = Keypair.generate().publicKey.toBase58();
    const poolAddress = Keypair.generate().publicKey.toBase58();

    mockApis({ tokenMint, poolAddress, priceMultiplier: 1 });

    // 1. Entry
    db.tryAcquireSignatureLock("SIG_FLOW_ENTRY", "webhook");
    const entryRoute = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_FLOW_ENTRY",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 1_000_000_000n,
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    expect(entryRoute.route).toBe("ENTRY");
    if (entryRoute.route !== "ENTRY" || !entryRoute.result.position) throw new Error("Expected open");
    const pos = entryRoute.result.position;
    expect(entryRoute.result.entryFeeLamports).toBe(5_000_000n);
    expect(entryRoute.result.boomerangRawAmount).toBe(8_000_000n);

    // 2. Tap 50% (4,000,000 raw) -> FEE_HARVEST + bookmark bounced back + position stays OPEN
    db.tryAcquireSignatureLock("SIG_FLOW_50PCT", "webhook");
    const harvest50 = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_FLOW_50PCT",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 4_000_000n,
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    expect(harvest50.route).toBe("FEE_HARVEST");
    if (harvest50.route === "FEE_HARVEST") {
      expect(harvest50.result.bounceBackSignature).toBeDefined();
    }
    expect(db.getPositionByReceiptMint(pos.receipt_mint)?.status).toBe("OPEN");

    // 3. Send 100% bookmark to dedicated @claimlp -> FEE_HARVEST (NOT exit!) + bounce back
    db.tryAcquireSignatureLock("SIG_FLOW_CLAIMLP", "webhook");
    const harvestClaimWallet = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_FLOW_CLAIMLP",
        source: "webhook",
        senderWallet,
        destinationWallet: claimKp.publicKey.toBase58(),
        mint: tokenMint,
        rawAmount: 8_000_000n,
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    expect(harvestClaimWallet.route).toBe("FEE_HARVEST");
    expect(db.getPositionByReceiptMint(pos.receipt_mint)?.status).toBe("OPEN");

    // 4. Native SOL Escape Hatch (0.001 SOL) parsed via Helius webhook -> FULL EXIT + SOL trigger refunded
    const solEscapeEvents = parseHeliusEnhancedTransaction(
      {
        signature: "SIG_SOL_ESCAPE_1",
        type: "TRANSFER",
        feePayer: senderWallet,
        nativeTransfers: [
          {
            fromUserAccount: senderWallet,
            toUserAccount: config.strategies.BALANCED.address,
            amount: 1_000_000, // 0.001 SOL
          },
        ],
      },
      config
    );
    expect(solEscapeEvents.length).toBe(1);
    expect(solEscapeEvents[0].isNativeSol).toBe(true);

    db.tryAcquireSignatureLock("SIG_SOL_ESCAPE_1", "webhook");
    const escapeRoute = await routeIncomingTransfer({ connection, config, db }, solEscapeEvents[0]);
    expect(escapeRoute.route).toBe("EXIT");
    if (escapeRoute.route === "EXIT") {
      // Payout includes 1.0 SOL + 0.057 SOL rent (minus 1% fee) + 0.001 SOL refunded fee-free!
      expect(escapeRoute.result.netSolLamports).toBe(1_046_430_000n + 1_000_000n);
    }
    expect(db.getPositionByReceiptMint(pos.receipt_mint)?.status).toBe("CLOSED");

    // 5. Verify self-paid bounce-backs & health endpoint
    const selfPaid = parseHeliusEnhancedTransaction(
      {
        signature: "SIG_SELF_BOUNCE",
        type: "TRANSFER",
        feePayer: config.strategies.BALANCED.address,
        tokenTransfers: [
          {
            fromUserAccount: poolAddress,
            toUserAccount: config.strategies.BALANCED.address,
            tokenAmount: 500,
            mint: tokenMint,
          },
        ],
      },
      config
    );
    expect(selfPaid.length).toBe(0);

    const server = createAppServer({ config, db, connection });
    try {
      const healthRes = await originalFetch(`http://127.0.0.1:${server.port}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        boomerangCarveOutSol: number;
        wallets: { CLAIM?: { handle: string } };
      };
      expect(healthJson.boomerangCarveOutSol).toBe(0.008);
      expect(healthJson.wallets.CLAIM?.handle).toBe("@claimlp");
    } finally {
      server.stop();
    }

    db.close();
  });

  test("Auto-creates permissionless Meteora DLMM pool when 0 pools exist on Datapi", async () => {
    const config = createTestConfig({ AUTO_CREATE_MISSING_POOL: "true" });
    const db = new ZapDatabase(":memory:");
    const connection = new Connection("http://127.0.0.1:8899", "confirmed");
    const senderWallet = Keypair.generate().publicKey.toBase58();
    const tokenMint = Keypair.generate().publicKey.toBase58();

    // Mock Jupiter Swap v1 + EMPTY Meteora Datapi response (0 existing pools!)
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes("/quote")) {
        const u = new URL(url);
        const swapMode = u.searchParams.get("swapMode") ?? "ExactIn";
        const amount = BigInt(u.searchParams.get("amount") ?? "0");
        return Response.json({
          inputMint: tokenMint,
          inAmount: amount.toString(),
          outputMint: WSOL_MINT_STR,
          outAmount: amount.toString(),
          otherAmountThreshold: amount.toString(),
          swapMode,
          slippageBps: 200,
          priceImpactPct: "0.01",
          routePlan: [],
        });
      }

      if (url.includes("meteora.ag")) {
        return Response.json({ total: 0, data: [], groups: [] });
      }

      if (url.includes("tokens.jup.ag/token/")) {
        return Response.json({ symbol: "NEWCOIN", name: "New Pump Coin", decimals: 6 });
      }

      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    // Anti-grief guard: 0.40 SOL on brand-new coin with 0 pools (< 0.50 SOL min) -> refunded 100%!
    db.tryAcquireSignatureLock("SIG_NEW_POOL_SMALL", "webhook");
    const smallNewPool = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_NEW_POOL_SMALL",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 400_000_000n, // 0.40 SOL < 0.50 SOL anti-grief min
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    expect(smallNewPool.route).toBe("ENTRY");
    if (smallNewPool.route === "ENTRY") {
      expect(smallNewPool.result.status).toBe("REFUNDED");
    }

    // 0.60 SOL deposit on brand-new coin with 0 pools (>= 0.50 SOL) -> auto-creates DLMM pool & opens LP!
    db.tryAcquireSignatureLock("SIG_NEW_POOL_1", "webhook");
    const entryRoute = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_NEW_POOL_1",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 600_000_000n, // 0.60 SOL
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );

    expect(entryRoute.route).toBe("ENTRY");
    if (entryRoute.route !== "ENTRY") throw new Error("Expected ENTRY");
    expect(entryRoute.result.status).toBe("OPENED");
    expect(entryRoute.result.position?.token_symbol).toBe("NEWCOIN");
    expect(entryRoute.result.boomerangRawAmount).toBe(8_000_000n);
    db.close();
  });

  test("MAX_DEPOSIT_SOL (5.0 SOL) auto-refunds 100% raw tokens and logs REFUNDED_OVER_CAP", async () => {
    const config = createTestConfig({ MAX_DEPOSIT_SOL: "5.0" });
    const db = new ZapDatabase(":memory:");
    const connection = new Connection("http://127.0.0.1:8899", "confirmed");
    const senderWallet = Keypair.generate().publicKey.toBase58();
    const tokenMint = Keypair.generate().publicKey.toBase58();
    const poolAddress = Keypair.generate().publicKey.toBase58();

    mockApis({ tokenMint, poolAddress, priceMultiplier: 1 });

    db.tryAcquireSignatureLock("SIG_OVER_CAP_1", "webhook");
    const overCapRoute = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: "SIG_OVER_CAP_1",
        source: "webhook",
        senderWallet,
        destinationWallet: config.strategies.BALANCED.address,
        mint: tokenMint,
        rawAmount: 6_000_000_000n, // 6.0 SOL > 5.0 SOL cap!
        decimals: 6,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );

    expect(overCapRoute.route).toBe("ENTRY");
    if (overCapRoute.route !== "ENTRY") throw new Error("Expected ENTRY");
    expect(overCapRoute.result.status).toBe("REFUNDED_OVER_CAP");
    expect(overCapRoute.result.refundSignature).toBeDefined();

    const sigRow = db.db
      .prepare("SELECT status FROM processed_signatures WHERE signature = ?")
      .get("SIG_OVER_CAP_1") as { status: string };
    expect(sigRow.status).toBe("REFUNDED_OVER_CAP");
    expect(db.getOpenPositions().length).toBe(0);
    db.close();
  });

  test("HELIUS_WEBHOOK_SECRET rejects unauthorized webhook requests with 401", async () => {
    const config = createTestConfig({ HELIUS_WEBHOOK_SECRET: "super-secret-token-99" });
    const db = new ZapDatabase(":memory:");
    const connection = new Connection("http://127.0.0.1:8899", "confirmed");
    const server = createAppServer({ config, db, connection });

    try {
      const base = `http://127.0.0.1:${server.port}`;
      const badRes = await originalFetch(`${base}/webhook/helius`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "wrong-secret" },
        body: JSON.stringify([]),
      });
      expect(badRes.status).toBe(401);

      const goodRes = await originalFetch(`${base}/webhook/helius`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "super-secret-token-99" },
        body: JSON.stringify([]),
      });
      expect(goodRes.status).toBe(200);
    } finally {
      server.stop();
      db.close();
    }
  });

  test("Per-wallet concurrency mutex strictly serializes 5 simultaneous operations on the same wallet", async () => {
    const walletA = Keypair.generate().publicKey.toBase58();
    let activeConcurrent = 0;
    let maxObservedConcurrency = 0;
    const executionOrder: number[] = [];

    await Promise.all(
      [1, 2, 3, 4, 5].map((id) =>
        withWalletsMutex([walletA], async () => {
          activeConcurrent++;
          maxObservedConcurrency = Math.max(maxObservedConcurrency, activeConcurrent);
          await new Promise((r) => setTimeout(r, 15));
          executionOrder.push(id);
          activeConcurrent--;
        })
      )
    );

    expect(maxObservedConcurrency).toBe(1);
    expect(executionOrder).toEqual([1, 2, 3, 4, 5]);
  });
});
