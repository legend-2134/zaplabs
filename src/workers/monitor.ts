import { PublicKey } from "@solana/web3.js";
import type { PositionRecord } from "../db/schema";
import { executeAutomatedExit, type ExitContext } from "../engine/exit";
import { accruePositionTimePoints } from "../engine/points";
import { schedulePointsSnapshotSync } from "../engine/pointsSync";
import { getPositionOnChainValue, isPositionFilledToSol, loadDlmmPool } from "../services/meteora";
import { checkGraduationGuard } from "../services/pumpCurve";

export interface MonitorTickSummary {
  checked: number;
  autoCashedOut: number;
  graduationExited: number;
  errors: number;
}

/**
 * Background 10-second worker watching all `OPEN` Meteora DLMM positions for:
 * 1. **Auto-Take-Profit on Range Fill:** When `activeBin.binId` clears the upside bound
 *    (`activeBin.binId > upper_bin_id` for standard TOKEN/WSOL pools), 100% of tokens have
 *    converted to WSOL + fees -> auto-close, deduct 1% fee, beam pure SOL to `owner_wallet`.
 * 2. **Pre-Graduation Safety Guard:** If the underlying token is an ungraduated Pump.fun
 *    bonding curve token at `>= 95%` completion -> auto-close & return funds before PumpSwap
 *    migration pause arbitrage.
 */
export class PositionMonitorWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickRunning = false;
  private activePositionLocks = new Set<string>();
  /** Consecutive ticks a position was seen missing/empty on-chain (guards against RPC lag). */
  private onChainMisses = new Map<string, number>();
  private static readonly MISSES_BEFORE_CLOSE = 3;

  constructor(private readonly ctx: ExitContext) {}

  public start(): void {
    console.log(
      `[monitor] Starting background Auto-Take-Profit & ${this.ctx.config.pumpGraduationGuardPct}% Graduation Watcher (${this.ctx.config.monitorIntervalMs}ms interval)`
    );
    this.timer = setInterval(() => {
      void this.runTick();
    }, this.ctx.config.monitorIntervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async runTick(): Promise<MonitorTickSummary> {
    const summary: MonitorTickSummary = {
      checked: 0,
      autoCashedOut: 0,
      graduationExited: 0,
      errors: 0,
    };

    if (this.tickRunning) {
      return summary;
    }

    this.tickRunning = true;
    try {
      const openPositions = this.ctx.db.getOpenPositions();
      if (openPositions.length === 0) {
        return summary;
      }

      // Cache activeBin per pool within a single tick to minimize RPC load
      const poolActiveBinCache = new Map<string, number>();

      for (const position of openPositions) {
        if (this.activePositionLocks.has(position.position_pubkey)) {
          continue;
        }
        this.activePositionLocks.add(position.position_pubkey);
        summary.checked++;

        try {
          const outcome = await this.evaluatePosition(position, poolActiveBinCache);
          if (outcome === "AUTO_CASHED_OUT") summary.autoCashedOut++;
          if (outcome === "GRADUATION_EXITED") summary.graduationExited++;
        } catch (err) {
          summary.errors++;
          console.error(
            `[monitor] Error evaluating position ${position.position_pubkey}:`,
            err instanceof Error ? err.message : String(err)
          );
        } finally {
          this.activePositionLocks.delete(position.position_pubkey);
        }
      }
    } finally {
      this.tickRunning = false;
    }

    return summary;
  }

  private async evaluatePosition(
    position: PositionRecord,
    poolActiveBinCache: Map<string, number>
  ): Promise<"HOLD" | "AUTO_CASHED_OUT" | "GRADUATION_EXITED"> {
    const { connection, config } = this.ctx;

    // 0. Verify the position still holds liquidity on-chain. Vault owners can close or drain their
    //    position directly through the vault program; stop tracking/awarding points when they do
    //    (red-team 2026-12-03 finding #5).
    let currentSolValue: number | undefined;
    if (!config.dryRun) {
      const onChain = await getPositionOnChainValue(
        connection,
        position.pool_address,
        position.position_pubkey
      );
      if (!onChain.exists || onChain.valueLamports === 0n) {
        const misses = (this.onChainMisses.get(position.position_pubkey) ?? 0) + 1;
        this.onChainMisses.set(position.position_pubkey, misses);
        if (misses < PositionMonitorWorker.MISSES_BEFORE_CLOSE) {
          return "HOLD"; // no points this tick; confirm on later ticks before closing
        }
        this.onChainMisses.delete(position.position_pubkey);
        console.warn(
          `[monitor] Position ${position.position_pubkey} ${
            onChain.exists ? "has no liquidity" : "no longer exists"
          } on-chain — marking CLOSED_EXTERNALLY`
        );
        this.ctx.db.markPositionClosed(position.receipt_mint, "CLOSED_EXTERNALLY");
        return "HOLD";
      }
      this.onChainMisses.delete(position.position_pubkey);
      currentSolValue = Number(onChain.valueLamports) / 1_000_000_000;
    }

    // 1. Check Upper-Bin Auto-Take-Profit (Range Fill -> 100% WSOL + fees)
    let activeBinId = poolActiveBinCache.get(position.pool_address);
    if (activeBinId === undefined && !config.dryRun) {
      const dlmmPool = await loadDlmmPool(connection, position.pool_address);
      const activeBin = await dlmmPool.getActiveBin();
      activeBinId = activeBin.binId;
      poolActiveBinCache.set(position.pool_address, activeBinId);
    }

    if (
      activeBinId !== undefined &&
      isPositionFilledToSol({
        activeBinId,
        lowerBinId: position.lower_bin_id,
        upperBinId: position.upper_bin_id,
        isTokenX: position.is_token_x === 1,
      })
    ) {
      const res = await executeAutomatedExit(this.ctx, position, {
        payoutType: "AUTO_TAKE_PROFIT",
        closeStatus: "AUTO_CASHED_OUT",
        reason: `Range filled to 100% SOL (activeBin=${activeBinId}, range=[${position.lower_bin_id}..${position.upper_bin_id}])`,
      });
      if (res.status === "COMPLETED") {
        return "AUTO_CASHED_OUT";
      }
    }

    // 2. Check Pre-Graduation Safety Guard (>= 95% Pump.fun bonding curve completion)
    if (!config.dryRun) {
      const guard = await checkGraduationGuard(
        connection,
        new PublicKey(position.token_mint),
        config.pumpGraduationGuardPct
      );
      if (guard.shouldExit) {
        const res = await executeAutomatedExit(this.ctx, position, {
          payoutType: "GRADUATION_GUARD",
          closeStatus: "GRADUATION_EXITED",
          reason:
            guard.reason ??
            `Pump.fun bonding curve >= ${config.pumpGraduationGuardPct}% graduation guard`,
        });
        if (res.status === "COMPLETED") {
          return "GRADUATION_EXITED";
        }
      }
    }

    // 3. Accrue periodic Time-In-Range Zap Points for active LP positions
    const accrued = accruePositionTimePoints(this.ctx.db, position, { currentSolValue });
    if (accrued > 0) {
      schedulePointsSnapshotSync(this.ctx.db, this.ctx.config);
    }

    return "HOLD";
  }
}
