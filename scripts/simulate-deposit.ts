import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { loadConfig, normalizeStrategyName, type StrategyName } from "../src/config";
import { ZapDatabase } from "../src/db/schema";
import { routeIncomingTransfer, type IncomingTransferEvent } from "../src/engine/router";
import { buildReceiptMetadataJson } from "../src/index";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const eqIdx = arg.indexOf("=");
    if (eqIdx === -1) {
      result[arg.slice(2)] = true;
    } else {
      result[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    }
  }
  return result;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const isLive = args.live === true;
  const rawStrategy = String(args.strategy ?? "BALANCED").toUpperCase();
  if (!["BALANCED", "UPONLY", "WICK", "TIGHT"].includes(rawStrategy)) {
    throw new Error(`Invalid --strategy=${rawStrategy}. Must be BALANCED, UPONLY, or WICK.`);
  }
  const strategyName: StrategyName = normalizeStrategyName(rawStrategy);

  // Default to BONK mainnet mint for real Jupiter + Meteora discovery test
  const tokenMint = String(args.mint ?? "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
  const decimals = Number(args.decimals ?? 5);
  const rawAmount = BigInt(String(args.amount ?? "250000000000")); // ~2.5M BONK
  const senderWallet = String(args.sender ?? Keypair.generate().publicKey.toBase58());
  const testLifecycle = args["test-lifecycle"] !== false;

  const config = loadConfig({
    ...process.env,
    DRY_RUN: isLive ? "false" : "true",
    ALLOW_EPHEMERAL_WALLETS: isLive ? "false" : "true",
    SQLITE_DB_PATH: isLive ? (process.env.SQLITE_DB_PATH ?? "./data/pump-zap-lp.sqlite") : ":memory:",
  });

  const db = new ZapDatabase(config.sqliteDbPath);
  const connection = new Connection(config.solanaRpcUrl, "confirmed");
  const strategy = config.strategies[strategyName];

  console.log("=====================================================================");
  console.log(`  Pump-Zap-LP Deposit Simulator (${isLive ? "LIVE MAINNET" : "DRY RUN"})`);
  console.log("=====================================================================");
  console.log(`  Strategy    : ${strategy.name} (${strategy.handle})`);
  console.log(`  Dest Wallet : ${strategy.address}`);
  console.log(`  Sender      : ${senderWallet}`);
  console.log(`  Token Mint  : ${tokenMint}`);
  console.log(`  Raw Amount  : ${rawAmount.toString()} (decimals=${decimals})`);
  console.log("=====================================================================\n");

  const entrySig = `SIM_ENTRY_${Date.now()}`;
  db.tryAcquireSignatureLock(entrySig, "simulation");

  const entryEvent: IncomingTransferEvent = {
    signature: entrySig,
    source: "simulation",
    senderWallet,
    destinationWallet: strategy.address,
    mint: tokenMint,
    rawAmount,
    decimals,
    tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
    isNativeSol: false,
  };

  console.log("[1] Running Entry Flow...");
  const entryRoute = await routeIncomingTransfer({ connection, config, db }, entryEvent);
  console.log("[1] Entry Result:", JSON.stringify(entryRoute, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

  if (entryRoute.route !== "ENTRY" || entryRoute.result.status !== "OPENED" || !entryRoute.result.position) {
    console.log("\nSimulation ended after Entry step (position not opened).");
    db.close();
    return;
  }

  const pos = entryRoute.result.position;
  console.log("\n[2] Dynamic Receipt Metadata JSON (/metadata/:mint.json):");
  console.log(JSON.stringify(buildReceiptMetadataJson(pos), null, 2));

  if (!isLive && testLifecycle) {
    const boomerangRaw = BigInt(pos.boomerang_raw_amount || "0");
    const halfBookmark = boomerangRaw / 2n;

    console.log(`\n[3] Simulating Tap 50% (${halfBookmark.toString()} raw) -> Collect Fees + Bounce Back...`);
    const harvestSig = `SIM_HARVEST_${Date.now()}`;
    db.tryAcquireSignatureLock(harvestSig, "simulation");
    const harvestRes = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: harvestSig,
        source: "simulation",
        senderWallet,
        destinationWallet: strategy.address,
        mint: tokenMint,
        rawAmount: halfBookmark,
        decimals,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    console.log("[3] Fee Harvest Result:", JSON.stringify(harvestRes, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

    console.log(`\n[4] Simulating Tap Max (${boomerangRaw.toString()} raw) -> 100% Full Exit...`);
    const fullSig = `SIM_FULL_${Date.now()}`;
    db.tryAcquireSignatureLock(fullSig, "simulation");
    const fullRes = await routeIncomingTransfer(
      { connection, config, db },
      {
        signature: fullSig,
        source: "simulation",
        senderWallet,
        destinationWallet: strategy.address,
        mint: tokenMint,
        rawAmount: boomerangRaw,
        decimals,
        tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      }
    );
    console.log("[4] Full Exit Result:", JSON.stringify(fullRes, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

    const payouts = db.listPayoutsByReceiptMint(pos.receipt_mint);
    console.log("\n[5] Recorded Payouts in SQLite:");
    for (const p of payouts) {
      console.log(
        `  - ${p.payout_type.padEnd(14)} | net=${(Number(p.net_sol_lamports) / LAMPORTS_PER_SOL).toFixed(
          5
        )} SOL | fee=${(Number(p.protocol_fee_lamports) / LAMPORTS_PER_SOL).toFixed(
          5
        )} SOL | rentRefunded=${(Number(p.rent_refunded_lamports) / LAMPORTS_PER_SOL).toFixed(
          5
        )} SOL`
      );
    }
  }

  db.close();
}

main().catch((err) => {
  console.error("[simulate-deposit] Failed:", err);
  process.exit(1);
});
