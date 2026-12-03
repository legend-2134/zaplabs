import type { AppConfig } from "../config";
import type { ZapDatabase } from "../db/schema";
import { POINTS_SEASON, getPointsTier } from "./points";

export interface PublicPointsWalletEntry {
  rank: number;
  wallet: string;
  totalPoints: number;
  entryPoints: number;
  timePoints: number;
  feePoints: number;
  bonusPoints: number;
  eventCount: number;
  lastActivityAt: number;
  tier: {
    code: string;
    name: string;
    perk: string;
  };
}

export interface PublicPointsSnapshot {
  season: string;
  genesisMultiplier: number;
  updatedAt: string;
  totals: {
    totalPoints: number;
    uniqueWallets: number;
    totalEvents: number;
  };
  wallets: Record<string, PublicPointsWalletEntry>;
  top20: PublicPointsWalletEntry[];
}

export function buildPublicPointsSnapshot(db: ZapDatabase): PublicPointsSnapshot {
  const rows = db.getPointsLeaderboard(500);
  const wallets: Record<string, PublicPointsWalletEntry> = {};
  const list: PublicPointsWalletEntry[] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const tier = getPointsTier(r.total_points);
    const entry: PublicPointsWalletEntry = {
      rank: i + 1,
      wallet: r.wallet,
      totalPoints: r.total_points,
      entryPoints: r.entry_points,
      timePoints: r.time_points,
      feePoints: r.fee_points,
      bonusPoints: r.bonus_points,
      eventCount: r.event_count,
      lastActivityAt: r.last_activity_at,
      tier: {
        code: tier.code,
        name: tier.name,
        perk: tier.perk,
      },
    };
    wallets[r.wallet] = entry;
    list.push(entry);
  }

  return {
    season: POINTS_SEASON.season,
    genesisMultiplier: POINTS_SEASON.genesisMultiplier,
    updatedAt: new Date().toISOString(),
    totals: db.getTotalPointsStats(),
    wallets,
    top20: list.slice(0, 20),
  };
}

/**
 * Outbound-only sync pushing the latest Season 01 Zap Points snapshot to Vercel Blob
 * so `pump-zap-lp.vercel.app` can display live wallet Points + Rank without ever exposing qwen-hub.
 */
export async function syncPointsSnapshotToBlob(
  db: ZapDatabase,
  config: AppConfig
): Promise<{ url?: string; skipped?: boolean }> {
  const token = config.blobReadWriteToken;
  if (!token || config.dryRun) {
    return { skipped: true };
  }

  const snapshot = buildPublicPointsSnapshot(db);
  const body = JSON.stringify(snapshot);

  const res = await fetch("https://blob.vercel-storage.com/points-snapshot.json", {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "x-api-version": "7",
      "x-add-random-suffix": "0",
      "x-allow-overwrite": "1",
      "x-content-type": "application/json",
      "x-cache-control-max-age": "15",
      "content-type": "application/json",
    },
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Vercel Blob PUT failed (${res.status}): ${text.slice(0, 200)}`);
  }

  const json = (await res.json()) as { url?: string };
  return { url: json.url };
}

let pendingSyncTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced fire-and-forget sync (coalesces bursts within 2s, never blocks trade execution). */
export function schedulePointsSnapshotSync(db: ZapDatabase, config: AppConfig): void {
  if (!config.blobReadWriteToken || config.dryRun) return;
  if (pendingSyncTimer) {
    clearTimeout(pendingSyncTimer);
  }
  pendingSyncTimer = setTimeout(() => {
    pendingSyncTimer = null;
    void syncPointsSnapshotToBlob(db, config)
      .then((res) => {
        if (res.url) {
          console.log(`[points-sync] Synced Season 01 snapshot -> ${res.url}`);
        }
      })
      .catch((err) => {
        console.warn(
          `[points-sync] Snapshot sync failed (non-fatal):`,
          err instanceof Error ? err.message : String(err)
        );
      });
  }, 1500);
}
