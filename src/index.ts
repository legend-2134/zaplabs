import { Connection } from "@solana/web3.js";
import { getConfig, type AppConfig } from "./config";
import { ZapDatabase, type PositionRecord, type PositionStatus } from "./db/schema";
import {
  POINTS_SEASON,
  backfillHistoricalPoints,
  getPointsTier,
} from "./engine/points";
import { syncPointsSnapshotToBlob } from "./engine/pointsSync";
import { handleHeliusWebhookRequest } from "./listeners/heliusWebhook";
import { RpcTransferPoller } from "./listeners/rpcPoller";
import { PositionMonitorWorker } from "./workers/monitor";

export function buildReceiptMetadataJson(position: PositionRecord) {
  const remainingPct = (
    (position.remaining_receipt_supply / Math.max(1, position.initial_receipt_supply)) *
    100
  ).toFixed(2);

  return {
    name: `ZapLP: $${position.token_symbol} (${position.strategy})`,
    symbol: `zLP-${position.token_symbol}`.slice(0, 10),
    description: `Pump-Zap-LP Meteora DLMM Position Receipt for $${position.token_symbol} (${position.strategy} strategy). Send bookmark tokens back to @zaplp, @uponlylp, or @wicklp to control your LP.`,
    image:
      position.token_image ??
      `https://ui-avatars.com/api/?name=${encodeURIComponent(
        position.token_symbol
      )}&background=0f172a&color=22c55e&bold=true&size=512`,
    external_url: `https://app.meteora.ag/dlmm/${position.pool_address}`,
    attributes: [
      { trait_type: "Strategy", value: position.strategy },
      { trait_type: "Underlying Token", value: position.token_symbol },
      { trait_type: "Underlying Mint", value: position.token_mint },
      { trait_type: "Meteora Pool", value: position.pool_address },
      { trait_type: "Position Account", value: position.position_pubkey },
      { trait_type: "Bin Range", value: `${position.lower_bin_id}..${position.upper_bin_id}` },
      { trait_type: "Entry Active Bin", value: String(position.entry_active_bin_id) },
      { trait_type: "Status", value: position.status },
      { trait_type: "Remaining Share", value: `${remainingPct}%` },
    ],
    properties: {
      category: "fungible",
      files: position.token_image
        ? [{ uri: position.token_image, type: "image/png" }]
        : [],
    },
  };
}

export function createAppServer(params: {
  config: AppConfig;
  db: ZapDatabase;
  connection: Connection;
}) {
  const { config, db, connection } = params;
  const ctx = { connection, config, db };

  return Bun.serve({
    port: config.port,
    hostname: config.host,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const { pathname } = url;

      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      };

      // CORS preflight support for metadata JSON consumers & dashboards
      if (req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders,
        });
      }

      // 1. Helius Enhanced Webhook endpoint
      if (req.method === "POST" && pathname === "/webhook/helius") {
        return handleHeliusWebhookRequest(req, ctx);
      }

      // 2. Dynamic Token-2022 Receipt Metadata JSON endpoint
      if (req.method === "GET" && pathname.startsWith("/metadata/") && pathname.endsWith(".json")) {
        const receiptMint = pathname.slice("/metadata/".length, -".json".length);
        const position = db.getPositionByReceiptMint(receiptMint);
        if (!position) {
          return Response.json(
            { error: `Receipt metadata not found for mint ${receiptMint}` },
            { status: 404 }
          );
        }
        return Response.json(buildReceiptMetadataJson(position), {
          headers: {
            "Cache-Control": "public, max-age=30",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }

      // 3. Health check & strategy wallet directory (also served at /api/stats & /stats)
      if (
        req.method === "GET" &&
        (pathname === "/health" || pathname === "/stats" || pathname === "/api/stats")
      ) {
        return Response.json(
          {
            status: "ok",
            service: "pump-zap-lp",
            dryRun: config.dryRun,
            listenerMode: config.listenerMode,
            entryFeeBps: config.entryFeeBps,
            protocolFeeBps: config.protocolFeeBps,
            minDepositSol: config.minDepositSol,
            minDepositNewPoolSol: config.minDepositNewPoolSol,
            maxDepositSol: config.maxDepositSol,
            vaultProgramId: config.vaultProgramId,
            useOnchainVault: config.useOnchainVault,
            rentSkimSol: config.rentSkimSol,
            poolCreationRentSkimSol: config.poolCreationRentSkimSol,
            boomerangCarveOutSol: config.boomerangCarveOutSol,
            refundPositionRentToUser: config.refundPositionRentToUser,
            wallets: {
              BALANCED: {
                handle: config.strategies.BALANCED.handle,
                label: config.strategies.BALANCED.label,
                shape: config.strategies.BALANCED.meteoraStrategy,
                rangeLabel: config.strategies.BALANCED.rangeLabel,
                splitLabel: config.strategies.BALANCED.splitLabel,
                address: config.strategies.BALANCED.address,
              },
              UPONLY: {
                handle: config.strategies.UPONLY.handle,
                label: config.strategies.UPONLY.label,
                shape: config.strategies.UPONLY.meteoraStrategy,
                rangeLabel: config.strategies.UPONLY.rangeLabel,
                splitLabel: config.strategies.UPONLY.splitLabel,
                address: config.strategies.UPONLY.address,
              },
              WICK: {
                handle: config.strategies.WICK.handle,
                label: config.strategies.WICK.label,
                shape: config.strategies.WICK.meteoraStrategy,
                rangeLabel: config.strategies.WICK.rangeLabel,
                splitLabel: config.strategies.WICK.splitLabel,
                address: config.strategies.WICK.address,
              },
              ...(config.claimWallet
                ? {
                    CLAIM: {
                      handle: config.claimWallet.handle,
                      label: "Fee Harvest Relay",
                      address: config.claimWallet.address,
                    },
                  }
                : {}),
            },
            stats: db.getStats(),
            points: {
              season: POINTS_SEASON.season,
              genesisMultiplier: POINTS_SEASON.genesisMultiplier,
              ...db.getTotalPointsStats(),
            },
            timestamp: new Date().toISOString(),
          },
          { headers: corsHeaders }
        );
      }

      // 4. List positions (optional ?status=OPEN&owner=<pubkey>&limit=50)
      if (req.method === "GET" && pathname === "/positions") {
        const limitParam = Number(url.searchParams.get("limit") ?? 100);
        const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(500, limitParam)) : 100;
        const ownerParam = url.searchParams.get("owner")?.trim();
        const statusParam = url.searchParams.get("status") as PositionStatus | null;
        let positions = ownerParam
          ? db.listPositionsByOwner(ownerParam, limit)
          : db.listPositions(limit, statusParam ?? undefined);
        if (ownerParam && statusParam) {
          positions = positions.filter((p) => p.status === statusParam);
        }
        return Response.json(
          {
            count: positions.length,
            positions,
          },
          { headers: corsHeaders }
        );
      }

      // 4b. List recent on-chain settlements / payouts
      if (req.method === "GET" && pathname === "/payouts") {
        const limitParam = Number(url.searchParams.get("limit") ?? 40);
        const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(200, limitParam)) : 40;
        const payouts = db.listRecentPayouts(limit);
        return Response.json({ count: payouts.length, payouts }, { headers: corsHeaders });
      }

      // 5. Inspect single position + payout history
      if (req.method === "GET" && pathname.startsWith("/positions/")) {
        const receiptMint = pathname.slice("/positions/".length);
        const position = db.getPositionByReceiptMint(receiptMint);
        if (!position) {
          return Response.json({ error: "Position not found" }, { status: 404, headers: corsHeaders });
        }
        const payouts = db.listPayoutsByReceiptMint(receiptMint);
        return Response.json({ position, payouts }, { headers: corsHeaders });
      }

      // 6. Season 01 Zap Points Leaderboard & Config
      if (req.method === "GET" && (pathname === "/points" || pathname === "/leaderboard")) {
        const limitParam = Number(url.searchParams.get("limit") ?? 50);
        const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(200, limitParam)) : 50;
        const leaderboard = db.getPointsLeaderboard(limit).map((row, idx) => ({
          rank: idx + 1,
          ...row,
          tier: getPointsTier(row.total_points),
        }));
        return Response.json(
          {
            season: POINTS_SEASON.season,
            config: POINTS_SEASON,
            totals: db.getTotalPointsStats(),
            leaderboard,
          },
          { headers: corsHeaders }
        );
      }

      // 7. Single-wallet Zap Points breakdown + event history
      if (req.method === "GET" && pathname.startsWith("/points/")) {
        const wallet = pathname.slice("/points/".length).trim();
        if (!wallet) {
          return Response.json({ error: "Wallet address required" }, { status: 400, headers: corsHeaders });
        }
        const summary = db.getWalletPointsSummary(wallet);
        const events = db.listPointsEventsByWallet(wallet, 50);
        return Response.json(
          {
            season: POINTS_SEASON.season,
            summary,
            tier: getPointsTier(summary.total_points),
            events,
          },
          { headers: corsHeaders }
        );
      }

      return Response.json({ error: "Not Found" }, { status: 404 });
    },
  });
}

async function main(): Promise<void> {
  const config = getConfig();
  const db = new ZapDatabase(config.sqliteDbPath);
  const backfill = backfillHistoricalPoints(db);
  if (backfill.eventsCreated > 0) {
    console.log(`[points] Backfilled ${backfill.eventsCreated} historical Season 01 Zap Points events`);
  }
  void syncPointsSnapshotToBlob(db, config)
    .then((res) => {
      if (res.url) {
        console.log(`[points-sync] Published Season 01 snapshot -> ${res.url}`);
      }
    })
    .catch((err) => {
      console.warn(
        `[points-sync] Initial snapshot sync failed (non-fatal):`,
        err instanceof Error ? err.message : String(err)
      );
    });
  const connection = new Connection(config.solanaRpcUrl, {
    commitment: "confirmed",
    wsEndpoint: config.solanaWsUrl,
  });

  const server = createAppServer({ config, db, connection });
  const monitor = new PositionMonitorWorker({ connection, config, db });
  const poller = new RpcTransferPoller({ connection, config, db });

  monitor.start();
  if (config.listenerMode === "poller" || config.listenerMode === "both") {
    await poller.start();
  }

  console.log(`
=====================================================================
  Pump-Zap-LP Engine Online
=====================================================================
  HTTP Server : http://${config.host}:${server.port}
  Public URL  : ${config.publicBaseUrl}
  RPC URL     : ${config.solanaRpcUrl.replace(/(api[-_]?key=)[^&]+/i, "$1***")}
  Listener    : ${config.listenerMode}
  Dry Run     : ${config.dryRun}
  Rent Refund : ${config.refundPositionRentToUser} (entryFee=${config.entryFeeBps} bps, exitFee=${config.protocolFeeBps} bps)
  Strategies  :
    - ${config.strategies.BALANCED.handle.padEnd(9)} (BALANCED · Wide Chop)        : ${config.strategies.BALANCED.address}
    - ${config.strategies.UPONLY.handle.padEnd(9)} (UPONLY   · Scale-Out Ladder) : ${config.strategies.UPONLY.address}
    - ${config.strategies.WICK.handle.padEnd(9)} (WICK     · Wick Catcher)     : ${config.strategies.WICK.address}${
      config.claimWallet
        ? `\n    - ${config.claimWallet.handle.padEnd(9)} (CLAIM    · Fee Harvest Only) : ${config.claimWallet.address}`
        : ""
    }
  UX Mode     : Boomerang Bookmark (~${config.boomerangCarveOutSol} SOL carve-out; 50%=Claim Fees, Max=Full Exit, 0.001 SOL=Escape Hatch)
=====================================================================
`);

  const shutdown = async () => {
    console.log("\n[server] Shutting down Pump-Zap-LP...");
    monitor.stop();
    await poller.stop();
    server.stop();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[fatal] Failed to start Pump-Zap-LP:", err);
    process.exit(1);
  });
}
