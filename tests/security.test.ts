import { describe, expect, test } from "bun:test";
import { Connection, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { WSOL_MINT_STR, loadConfig } from "../src/config";
import { ZapDatabase } from "../src/db/schema";
import { awardFeeHarvestPoints, accruePositionTimePoints } from "../src/engine/points";
import { routeIncomingTransfer } from "../src/engine/router";
import { createAppServer } from "../src/index";
import {
  assertPoolPriceSane,
  poolLamportsPerRawToken,
  priceDeviationBps,
} from "../src/services/meteora";

function cfg(overrides: Record<string, string> = {}) {
  return loadConfig({
    DRY_RUN: "true",
    ALLOW_EPHEMERAL_WALLETS: "true",
    SQLITE_DB_PATH: ":memory:",
    PORT: "0",
    PUBLIC_BASE_URL: "https://zap.example.com",
    ...overrides,
  });
}

function insertPos(db: ZapDatabase, owner: string, strategyWallet: string, mint: string, createdAgoMs = 0) {
  const k = Keypair.generate().publicKey.toBase58();
  const p = db.insertPosition({
    receipt_mint: k,
    position_pubkey: k,
    pool_address: Keypair.generate().publicKey.toBase58(),
    strategy: "BALANCED",
    strategy_wallet: strategyWallet,
    owner_wallet: owner,
    token_mint: mint,
    token_symbol: "T",
    token_name: "T",
    token_decimals: 6,
    token_program_id: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    is_token_x: true,
    lower_bin_id: 0,
    upper_bin_id: 68,
    entry_active_bin_id: 0,
    entry_token_amount: "1000000000",
    entry_sol_value: 1.0,
    boomerang_raw_amount: "8000000",
    initial_receipt_supply: 10_000,
    entry_signature: `sig-${Math.random()}`,
    open_tx_signature: `open-${Math.random()}`,
  });
  if (createdAgoMs) {
    (db as any).db.prepare("UPDATE positions SET created_at = ?, last_points_accrued_at = ? WHERE id = ?")
      .run(Date.now() - createdAgoMs, Date.now() - createdAgoMs, p.id);
  }
  return db.getPositionByReceiptMint(k)!;
}

describe("webhook hardening (finding #1)", () => {
  test("webhook is disabled (503) when no secret is configured", async () => {
    const config = cfg();
    const db = new ZapDatabase(":memory:");
    const server = createAppServer({ config, db, connection: new Connection("http://127.0.0.1:1") });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/webhook/helius`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "[]",
      });
      expect(res.status).toBe(503);
    } finally {
      server.stop();
      db.close();
    }
  });

  test("forged payload is never trusted: transfers are re-derived from chain", async () => {
    const config = cfg({ HELIUS_WEBHOOK_SECRET: "s3cret" });
    const db = new ZapDatabase(":memory:");
    let fetchedSig = "";
    // Fake RPC: the chain has no such transaction
    const connection = {
      getParsedTransaction: async (sig: string) => {
        fetchedSig = sig;
        return null;
      },
    } as unknown as Connection;
    const server = createAppServer({ config, db, connection });
    const sig = "5".repeat(88);
    const forged = [{
      signature: sig,
      feePayer: Keypair.generate().publicKey.toBase58(),
      tokenTransfers: [{
        fromUserAccount: Keypair.generate().publicKey.toBase58(),
        toUserAccount: config.strategies.BALANCED.address,
        mint: Keypair.generate().publicKey.toBase58(),
        tokenAmount: 1_000_000,
        rawTokenAmount: { tokenAmount: "1000000000000", decimals: 6 },
      }],
    }];
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/webhook/helius`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "s3cret" },
        body: JSON.stringify(forged),
      });
      const json = (await res.json()) as any;
      expect(res.status).toBe(200);
      expect(fetchedSig).toBe(sig);
      expect(json.results[0].status).toBe("NO_VERIFIED_TRANSFER");
      expect(db.isSignatureProcessed(sig)).toBe(false);
      expect(db.listPositions(10).length).toBe(0);
    } finally {
      server.stop();
      db.close();
    }
  }, 15_000);

  test("HOST defaults to loopback", () => {
    expect(cfg().host).toBe("127.0.0.1");
  });
});

describe("pool price sanity (finding #4)", () => {
  test("inverted pools invert the bin price", () => {
    expect(poolLamportsPerRawToken("0.5", true)).toBe(0.5);
    expect(poolLamportsPerRawToken("4", false)).toBe(0.25);
  });

  test("rejects pools far from market, accepts close ones", () => {
    expect(priceDeviationBps(1.1, 1)).toBeCloseTo(1000, 5);
    expect(() =>
      assertPoolPriceSane({ poolAddress: "P", activeBinPrice: "0.1", isTokenX: true, marketLamportsPerRaw: 1, maxDeviationBps: 1500 })
    ).toThrow(/refusing to LP/);
    expect(() =>
      assertPoolPriceSane({ poolAddress: "P", activeBinPrice: "1.05", isTokenX: true, marketLamportsPerRaw: 1, maxDeviationBps: 1500 })
    ).not.toThrow();
    expect(() =>
      assertPoolPriceSane({ poolAddress: "P", activeBinPrice: "NaN", isTokenX: true, marketLamportsPerRaw: 1, maxDeviationBps: 1500 })
    ).toThrow(/refusing to LP/);
  });
});

describe("points integrity (finding #5)", () => {
  test("fee-harvest points basis is capped per position per day", () => {
    const db = new ZapDatabase(":memory:");
    const pos = insertPos(db, "owner1", "wallet1", "mint1");
    // entry 1 SOL, cap 200 bps/day => 0.02 SOL of fees may earn points on day 1
    const first = awardFeeHarvestPoints(db, {
      position: pos,
      grossFeesLamports: BigInt(10 * LAMPORTS_PER_SOL), // forged/self-transferred 10 SOL
      triggerSignature: "t1",
      dailyCapBps: 200,
    });
    expect(db.getFeeHarvestPointsBasis(pos.id)).toBeCloseTo(0.02, 6);
    const second = awardFeeHarvestPoints(db, {
      position: pos,
      grossFeesLamports: BigInt(LAMPORTS_PER_SOL),
      triggerSignature: "t2",
      dailyCapBps: 200,
    });
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(0);
    db.close();
  });

  test("time points accrue on min(entry value, current on-chain value)", () => {
    const db = new ZapDatabase(":memory:");
    const a = insertPos(db, "o", "w", "m", 60 * 60 * 1000);
    const b = insertPos(db, "o", "w", "m2", 60 * 60 * 1000);
    const full = accruePositionTimePoints(db, a);
    const drained = accruePositionTimePoints(db, b, { currentSolValue: 0.01 });
    expect(drained).toBeCloseTo(full / 100, 1);
    db.close();
  });
});

describe("fee-harvest spam floor (finding #6)", () => {
  test("bookmark sends under 25% of the boomerang are ignored without any transfer", async () => {
    const config = cfg();
    const db = new ZapDatabase(":memory:");
    const owner = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    insertPos(db, owner, config.strategies.BALANCED.address, mint);
    const res = await routeIncomingTransfer(
      { config, db, connection: new Connection("http://127.0.0.1:1") },
      {
        signature: "dust-sig",
        source: "rpc_poller",
        senderWallet: owner,
        destinationWallet: config.strategies.BALANCED.address,
        mint,
        rawAmount: 1n,
        decimals: 6,
        tokenProgramId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      }
    );
    expect(res.route).toBe("IGNORED");
    db.close();
  });
});

void WSOL_MINT_STR;
