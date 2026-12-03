import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import { dirname } from "path";
import type { StrategyName } from "../config";

export type SignatureSource = "webhook" | "rpc_poller" | "simulation";
export type SignatureTransferType = "ENTRY" | "EXIT" | "FEE_HARVEST" | "IGNORED" | "UNKNOWN";
export type SignatureStatus =
  | "PROCESSING"
  | "COMPLETED"
  | "FAILED"
  | "IGNORED"
  | "REFUNDED_OVER_CAP";

export type PositionStatus =
  | "OPEN"
  | "CLOSED"
  | "AUTO_CASHED_OUT"
  | "GRADUATION_EXITED"
  | "CLOSED_EXTERNALLY"
  | "FAILED";

export type PayoutType =
  | "ENTRY_FEE"
  | "PARTIAL_EXIT"
  | "FULL_EXIT"
  | "FEE_HARVEST"
  | "AUTO_TAKE_PROFIT"
  | "GRADUATION_GUARD"
  | "REFUND";

export type PointsEventType =
  | "ZAP_ENTRY"
  | "POOL_BIRTH"
  | "TIME_IN_RANGE"
  | "FEE_HARVEST"
  | "AUTO_TP_BONUS";

export interface PointsEventRecord {
  id: number;
  idempotency_key: string;
  wallet: string;
  position_id: number | null;
  event_type: PointsEventType;
  base_points: number;
  multiplier: number;
  total_points: number;
  sol_basis: number;
  strategy: string | null;
  tx_signature: string | null;
  notes: string | null;
  created_at: number;
}

export interface NewPointsEventInput {
  idempotency_key: string;
  wallet: string;
  position_id?: number | null;
  event_type: PointsEventType;
  base_points: number;
  multiplier: number;
  total_points: number;
  sol_basis?: number;
  strategy?: string | null;
  tx_signature?: string | null;
  notes?: string | null;
}

export interface WalletPointsLeaderboardRow {
  wallet: string;
  total_points: number;
  event_count: number;
  entry_points: number;
  time_points: number;
  fee_points: number;
  bonus_points: number;
  last_activity_at: number;
}

export interface PositionRecord {
  id: number;
  receipt_mint: string;
  position_pubkey: string;
  vault_pda: string | null;
  pool_address: string;
  strategy: StrategyName;
  strategy_wallet: string;
  owner_wallet: string;
  token_mint: string;
  token_symbol: string;
  token_name: string;
  token_image: string | null;
  token_decimals: number;
  token_program_id: string;
  is_token_x: number;
  lower_bin_id: number;
  upper_bin_id: number;
  entry_active_bin_id: number;
  entry_token_amount: string;
  entry_sol_value: number;
  boomerang_raw_amount: string;
  initial_receipt_supply: number;
  remaining_receipt_supply: number;
  entry_signature: string;
  open_tx_signature: string | null;
  status: PositionStatus;
  last_points_accrued_at: number;
  last_fee_harvest_at: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

export interface NewPositionInput {
  receipt_mint: string;
  position_pubkey: string;
  vault_pda?: string | null;
  pool_address: string;
  strategy: StrategyName;
  strategy_wallet: string;
  owner_wallet: string;
  token_mint: string;
  token_symbol: string;
  token_name: string;
  token_image?: string | null;
  token_decimals: number;
  token_program_id: string;
  is_token_x: boolean;
  lower_bin_id: number;
  upper_bin_id: number;
  entry_active_bin_id: number;
  entry_token_amount: string;
  entry_sol_value: number;
  boomerang_raw_amount?: string;
  initial_receipt_supply: number;
  entry_signature: string;
  open_tx_signature?: string | null;
}

export interface PayoutRecord {
  id: number;
  position_id: number | null;
  receipt_mint: string | null;
  recipient_wallet: string;
  payout_type: PayoutType;
  trigger_signature: string | null;
  payout_signature: string | null;
  receipt_burned_raw: number;
  gross_sol_lamports: string;
  protocol_fee_lamports: string;
  rent_refunded_lamports: string;
  net_sol_lamports: string;
  notes: string | null;
  created_at: number;
}

export interface NewPayoutInput {
  position_id?: number | null;
  receipt_mint?: string | null;
  recipient_wallet: string;
  payout_type: PayoutType;
  trigger_signature?: string | null;
  payout_signature?: string | null;
  receipt_burned_raw?: number;
  gross_sol_lamports: bigint;
  protocol_fee_lamports: bigint;
  rent_refunded_lamports?: bigint;
  net_sol_lamports: bigint;
  notes?: string | null;
}

export class ZapDatabase {
  public readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS processed_signatures (
        signature TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        transfer_type TEXT NOT NULL DEFAULT 'UNKNOWN',
        status TEXT NOT NULL DEFAULT 'PROCESSING',
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        receipt_mint TEXT NOT NULL UNIQUE,
        position_pubkey TEXT NOT NULL UNIQUE,
        vault_pda TEXT,
        pool_address TEXT NOT NULL,
        strategy TEXT NOT NULL,
        strategy_wallet TEXT NOT NULL,
        owner_wallet TEXT NOT NULL,
        token_mint TEXT NOT NULL,
        token_symbol TEXT NOT NULL,
        token_name TEXT NOT NULL,
        token_image TEXT,
        token_decimals INTEGER NOT NULL,
        token_program_id TEXT NOT NULL,
        is_token_x INTEGER NOT NULL,
        lower_bin_id INTEGER NOT NULL,
        upper_bin_id INTEGER NOT NULL,
        entry_active_bin_id INTEGER NOT NULL,
        entry_token_amount TEXT NOT NULL,
        entry_sol_value REAL NOT NULL,
        boomerang_raw_amount TEXT NOT NULL DEFAULT '0',
        initial_receipt_supply INTEGER NOT NULL DEFAULT 10000,
        remaining_receipt_supply INTEGER NOT NULL DEFAULT 10000,
        entry_signature TEXT NOT NULL,
        open_tx_signature TEXT,
        status TEXT NOT NULL DEFAULT 'OPEN',
        last_points_accrued_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);
      CREATE INDEX IF NOT EXISTS idx_positions_owner ON positions(owner_wallet);
      CREATE INDEX IF NOT EXISTS idx_positions_token_mint ON positions(token_mint);

      CREATE TABLE IF NOT EXISTS payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        position_id INTEGER REFERENCES positions(id),
        receipt_mint TEXT,
        recipient_wallet TEXT NOT NULL,
        payout_type TEXT NOT NULL,
        trigger_signature TEXT,
        payout_signature TEXT,
        receipt_burned_raw INTEGER NOT NULL DEFAULT 0,
        gross_sol_lamports TEXT NOT NULL,
        protocol_fee_lamports TEXT NOT NULL,
        rent_refunded_lamports TEXT NOT NULL DEFAULT '0',
        net_sol_lamports TEXT NOT NULL,
        notes TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_payouts_receipt_mint ON payouts(receipt_mint);
      CREATE INDEX IF NOT EXISTS idx_payouts_recipient ON payouts(recipient_wallet);

      CREATE TABLE IF NOT EXISTS points_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        wallet TEXT NOT NULL,
        position_id INTEGER REFERENCES positions(id),
        event_type TEXT NOT NULL,
        base_points REAL NOT NULL,
        multiplier REAL NOT NULL DEFAULT 1.0,
        total_points REAL NOT NULL,
        sol_basis REAL NOT NULL DEFAULT 0,
        strategy TEXT,
        tx_signature TEXT,
        notes TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_points_wallet ON points_events(wallet);
      CREATE INDEX IF NOT EXISTS idx_points_event_type ON points_events(event_type);
      CREATE INDEX IF NOT EXISTS idx_points_created_at ON points_events(created_at);
    `);

    // Idempotent schema migrations for existing SQLite databases
    const cols = this.db.prepare("PRAGMA table_info(positions)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "boomerang_raw_amount")) {
      this.db.exec(
        "ALTER TABLE positions ADD COLUMN boomerang_raw_amount TEXT NOT NULL DEFAULT '0';"
      );
    }
    if (!cols.some((c) => c.name === "last_points_accrued_at")) {
      this.db.exec(
        "ALTER TABLE positions ADD COLUMN last_points_accrued_at INTEGER NOT NULL DEFAULT 0;"
      );
      this.db.exec(
        "UPDATE positions SET last_points_accrued_at = created_at WHERE last_points_accrued_at = 0;"
      );
    }
    if (!cols.some((c) => c.name === "vault_pda")) {
      this.db.exec("ALTER TABLE positions ADD COLUMN vault_pda TEXT;");
    }
    if (!cols.some((c) => c.name === "last_fee_harvest_at")) {
      this.db.exec(
        "ALTER TABLE positions ADD COLUMN last_fee_harvest_at INTEGER NOT NULL DEFAULT 0;"
      );
    }
  }

  /**
   * Atomically claims an idempotency lock for a Solana transaction signature.
   * Returns `true` if this caller acquired the lock, or `false` if already seen.
   */
  public tryAcquireSignatureLock(signature: string, source: SignatureSource): boolean {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO processed_signatures (
        signature, source, transfer_type, status, created_at, updated_at
      ) VALUES (?, ?, 'UNKNOWN', 'PROCESSING', ?, ?)
    `);
    const result = stmt.run(signature, source, now, now);
    return result.changes === 1;
  }

  public isSignatureProcessed(signature: string): boolean {
    const row = this.db
      .prepare("SELECT signature FROM processed_signatures WHERE signature = ?")
      .get(signature);
    return row != null;
  }

  public updateSignatureStatus(
    signature: string,
    status: SignatureStatus,
    transferType?: SignatureTransferType,
    errorMessage?: string | null
  ): void {
    const now = Date.now();
    if (transferType) {
      this.db
        .prepare(
          `UPDATE processed_signatures
           SET status = ?, transfer_type = ?, error_message = ?, updated_at = ?
           WHERE signature = ?`
        )
        .run(status, transferType, errorMessage ?? null, now, signature);
    } else {
      this.db
        .prepare(
          `UPDATE processed_signatures
           SET status = ?, error_message = ?, updated_at = ?
           WHERE signature = ?`
        )
        .run(status, errorMessage ?? null, now, signature);
    }
  }

  public insertPosition(input: NewPositionInput): PositionRecord {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO positions (
        receipt_mint, position_pubkey, vault_pda, pool_address, strategy, strategy_wallet,
        owner_wallet, token_mint, token_symbol, token_name, token_image,
        token_decimals, token_program_id, is_token_x,
        lower_bin_id, upper_bin_id, entry_active_bin_id,
        entry_token_amount, entry_sol_value, boomerang_raw_amount,
        initial_receipt_supply, remaining_receipt_supply,
        entry_signature, open_tx_signature, status, last_points_accrued_at, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, 'OPEN', ?, ?, ?
      )
    `);

    const res = stmt.run(
      input.receipt_mint,
      input.position_pubkey,
      input.vault_pda ?? null,
      input.pool_address,
      input.strategy,
      input.strategy_wallet,
      input.owner_wallet,
      input.token_mint,
      input.token_symbol,
      input.token_name,
      input.token_image ?? null,
      input.token_decimals,
      input.token_program_id,
      input.is_token_x ? 1 : 0,
      input.lower_bin_id,
      input.upper_bin_id,
      input.entry_active_bin_id,
      input.entry_token_amount,
      input.entry_sol_value,
      input.boomerang_raw_amount ?? "0",
      input.initial_receipt_supply,
      input.initial_receipt_supply,
      input.entry_signature,
      input.open_tx_signature ?? null,
      now,
      now,
      now
    );

    const created = this.getPositionById(Number(res.lastInsertRowid));
    if (!created) {
      throw new Error("Failed to read back inserted position record");
    }
    return created;
  }

  public getPositionById(id: number): PositionRecord | null {
    return (
      (this.db.prepare("SELECT * FROM positions WHERE id = ?").get(id) as PositionRecord | null) ??
      null
    );
  }

  public getPositionByReceiptMint(receiptMint: string): PositionRecord | null {
    return (
      (this.db
        .prepare("SELECT * FROM positions WHERE receipt_mint = ?")
        .get(receiptMint) as PositionRecord | null) ?? null
    );
  }

  /**
   * Finds an active `OPEN` position matching `(owner_wallet, token_mint)`, preferring
   * the destination strategy wallet first and falling back to any of our 3 strategy wallets.
   */
  public findOpenPositionForOwnerAndMint(
    ownerWallet: string,
    tokenMint: string,
    preferredStrategyWallet?: string
  ): PositionRecord | null {
    if (preferredStrategyWallet) {
      const preferred = this.db
        .prepare(
          `SELECT * FROM positions
           WHERE status = 'OPEN' AND owner_wallet = ? AND token_mint = ? AND strategy_wallet = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(ownerWallet, tokenMint, preferredStrategyWallet) as PositionRecord | null;
      if (preferred) return preferred;
    }

    return (
      (this.db
        .prepare(
          `SELECT * FROM positions
           WHERE status = 'OPEN' AND owner_wallet = ? AND token_mint = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(ownerWallet, tokenMint) as PositionRecord | null) ?? null
    );
  }

  /**
   * Finds all `OPEN` positions for `ownerWallet` on a given strategy wallet
   * (used by the native SOL escape hatch trigger).
   */
  public findOpenPositionsForOwner(
    ownerWallet: string,
    strategyWallet?: string
  ): PositionRecord[] {
    if (strategyWallet) {
      const matching = this.db
        .prepare(
          `SELECT * FROM positions
           WHERE status = 'OPEN' AND owner_wallet = ? AND strategy_wallet = ?
           ORDER BY created_at DESC`
        )
        .all(ownerWallet, strategyWallet) as PositionRecord[];
      if (matching.length > 0) return matching;
    }

    return this.db
      .prepare(
        `SELECT * FROM positions
         WHERE status = 'OPEN' AND owner_wallet = ?
         ORDER BY created_at DESC`
      )
      .all(ownerWallet) as PositionRecord[];
  }

  public getOpenPositions(): PositionRecord[] {
    return this.db
      .prepare("SELECT * FROM positions WHERE status = 'OPEN' ORDER BY created_at ASC")
      .all() as PositionRecord[];
  }

  public listPositions(limit = 100, status?: PositionStatus): PositionRecord[] {
    if (status) {
      return this.db
        .prepare("SELECT * FROM positions WHERE status = ? ORDER BY created_at DESC LIMIT ?")
        .all(status, limit) as PositionRecord[];
    }
    return this.db
      .prepare("SELECT * FROM positions ORDER BY created_at DESC LIMIT ?")
      .all(limit) as PositionRecord[];
  }

  public updatePositionAfterPartialExit(receiptMint: string, newRemainingSupply: number): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE positions
         SET remaining_receipt_supply = ?, updated_at = ?
         WHERE receipt_mint = ?`
      )
      .run(Math.max(0, newRemainingSupply), now, receiptMint);
  }

  public markPositionClosed(
    receiptMint: string,
    status: Exclude<PositionStatus, "OPEN">
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE positions
         SET status = ?, remaining_receipt_supply = 0, updated_at = ?, closed_at = ?
         WHERE receipt_mint = ?`
      )
      .run(status, now, now, receiptMint);
  }

  public insertPayout(input: NewPayoutInput): PayoutRecord {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO payouts (
          position_id, receipt_mint, recipient_wallet, payout_type,
          trigger_signature, payout_signature, receipt_burned_raw,
          gross_sol_lamports, protocol_fee_lamports, rent_refunded_lamports,
          net_sol_lamports, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.position_id ?? null,
        input.receipt_mint ?? null,
        input.recipient_wallet,
        input.payout_type,
        input.trigger_signature ?? null,
        input.payout_signature ?? null,
        input.receipt_burned_raw ?? 0,
        input.gross_sol_lamports.toString(),
        input.protocol_fee_lamports.toString(),
        (input.rent_refunded_lamports ?? 0n).toString(),
        input.net_sol_lamports.toString(),
        input.notes ?? null,
        now
      );

    return this.db
      .prepare("SELECT * FROM payouts WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as PayoutRecord;
  }

  public listPayoutsByReceiptMint(receiptMint: string): PayoutRecord[] {
    return this.db
      .prepare("SELECT * FROM payouts WHERE receipt_mint = ? ORDER BY created_at DESC")
      .all(receiptMint) as PayoutRecord[];
  }

  public listRecentPayouts(limit = 40): PayoutRecord[] {
    return this.db
      .prepare("SELECT * FROM payouts ORDER BY created_at DESC LIMIT ?")
      .all(limit) as PayoutRecord[];
  }

  public listPositionsByOwner(ownerWallet: string, limit = 100): PositionRecord[] {
    return this.db
      .prepare("SELECT * FROM positions WHERE owner_wallet = ? ORDER BY created_at DESC LIMIT ?")
      .all(ownerWallet, limit) as PositionRecord[];
  }

  public updatePositionPointsAccruedAt(positionId: number, timestampMs: number): void {
    this.db
      .prepare("UPDATE positions SET last_points_accrued_at = ? WHERE id = ?")
      .run(timestampMs, positionId);
  }

  public updateLastFeeHarvestAt(positionId: number, timestampMs: number): void {
    this.db
      .prepare("UPDATE positions SET last_fee_harvest_at = ? WHERE id = ?")
      .run(timestampMs, positionId);
  }

  /** Total SOL basis already counted for FEE_HARVEST points on one position. */
  public getFeeHarvestPointsBasis(positionId: number): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(sol_basis), 0) AS basis FROM points_events WHERE position_id = ? AND event_type = 'FEE_HARVEST'"
      )
      .get(positionId) as { basis: number } | null;
    return Number(row?.basis ?? 0);
  }

  public updateBoomerangRawAmount(positionId: number, newBoomerangRaw: string): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE positions SET boomerang_raw_amount = ?, updated_at = ? WHERE id = ?")
      .run(newBoomerangRaw, now, positionId);
  }

  /**
   * Idempotently inserts a Zap Points event. Returns `true` if inserted, `false` if duplicate key.
   */
  public insertPointsEvent(input: NewPointsEventInput): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO points_events (
          idempotency_key, wallet, position_id, event_type,
          base_points, multiplier, total_points, sol_basis,
          strategy, tx_signature, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.idempotency_key,
        input.wallet,
        input.position_id ?? null,
        input.event_type,
        input.base_points,
        input.multiplier,
        input.total_points,
        input.sol_basis ?? 0,
        input.strategy ?? null,
        input.tx_signature ?? null,
        input.notes ?? null,
        now
      );
    return res.changes === 1;
  }

  public getPointsLeaderboard(limit = 50): WalletPointsLeaderboardRow[] {
    return this.db
      .prepare(
        `SELECT
          wallet,
          ROUND(SUM(total_points), 2) as total_points,
          COUNT(*) as event_count,
          ROUND(SUM(CASE WHEN event_type = 'ZAP_ENTRY' THEN total_points ELSE 0 END), 2) as entry_points,
          ROUND(SUM(CASE WHEN event_type = 'TIME_IN_RANGE' THEN total_points ELSE 0 END), 2) as time_points,
          ROUND(SUM(CASE WHEN event_type = 'FEE_HARVEST' THEN total_points ELSE 0 END), 2) as fee_points,
          ROUND(SUM(CASE WHEN event_type IN ('POOL_BIRTH', 'AUTO_TP_BONUS') THEN total_points ELSE 0 END), 2) as bonus_points,
          MAX(created_at) as last_activity_at
        FROM points_events
        GROUP BY wallet
        ORDER BY total_points DESC, last_activity_at ASC
        LIMIT ?`
      )
      .all(limit) as WalletPointsLeaderboardRow[];
  }

  public getWalletPointsSummary(wallet: string): (WalletPointsLeaderboardRow & { rank: number | null }) {
    const row = this.db
      .prepare(
        `SELECT
          wallet,
          ROUND(SUM(total_points), 2) as total_points,
          COUNT(*) as event_count,
          ROUND(SUM(CASE WHEN event_type = 'ZAP_ENTRY' THEN total_points ELSE 0 END), 2) as entry_points,
          ROUND(SUM(CASE WHEN event_type = 'TIME_IN_RANGE' THEN total_points ELSE 0 END), 2) as time_points,
          ROUND(SUM(CASE WHEN event_type = 'FEE_HARVEST' THEN total_points ELSE 0 END), 2) as fee_points,
          ROUND(SUM(CASE WHEN event_type IN ('POOL_BIRTH', 'AUTO_TP_BONUS') THEN total_points ELSE 0 END), 2) as bonus_points,
          MAX(created_at) as last_activity_at
        FROM points_events
        WHERE wallet = ?
        GROUP BY wallet`
      )
      .get(wallet) as WalletPointsLeaderboardRow | null;

    if (!row) {
      return {
        wallet,
        total_points: 0,
        event_count: 0,
        entry_points: 0,
        time_points: 0,
        fee_points: 0,
        bonus_points: 0,
        last_activity_at: 0,
        rank: null,
      };
    }

    const higherCount = (
      this.db
        .prepare(
          `SELECT COUNT(*) as c FROM (
             SELECT wallet, SUM(total_points) as pts
             FROM points_events
             GROUP BY wallet
             HAVING pts > ?
           )`
        )
        .get(row.total_points) as { c: number }
    ).c;

    return {
      ...row,
      rank: higherCount + 1,
    };
  }

  public listPointsEventsByWallet(wallet: string, limit = 50): PointsEventRecord[] {
    return this.db
      .prepare("SELECT * FROM points_events WHERE wallet = ? ORDER BY created_at DESC LIMIT ?")
      .all(wallet, limit) as PointsEventRecord[];
  }

  public getTotalPointsStats(): { totalPoints: number; uniqueWallets: number; totalEvents: number } {
    const row = this.db
      .prepare(
        `SELECT
          COALESCE(ROUND(SUM(total_points), 2), 0) as totalPoints,
          COUNT(DISTINCT wallet) as uniqueWallets,
          COUNT(*) as totalEvents
        FROM points_events`
      )
      .get() as { totalPoints: number; uniqueWallets: number; totalEvents: number };
    return row;
  }

  public getStats(): {
    openPositions: number;
    totalPositions: number;
    totalPayouts: number;
    processedSignatures: number;
  } {
    const openPositions = (
      this.db.prepare("SELECT COUNT(*) as c FROM positions WHERE status = 'OPEN'").get() as {
        c: number;
      }
    ).c;
    const totalPositions = (
      this.db.prepare("SELECT COUNT(*) as c FROM positions").get() as { c: number }
    ).c;
    const totalPayouts = (
      this.db.prepare("SELECT COUNT(*) as c FROM payouts").get() as { c: number }
    ).c;
    const processedSignatures = (
      this.db.prepare("SELECT COUNT(*) as c FROM processed_signatures").get() as { c: number }
    ).c;

    return { openPositions, totalPositions, totalPayouts, processedSignatures };
  }

  public close(): void {
    this.db.close();
  }
}
