import { Connection, PublicKey } from "@solana/web3.js";

/** Official Pump.fun Bonding Curve Program ID on Solana Mainnet */
export const PUMP_FUN_PROGRAM_ID = new PublicKey(
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
);

/**
 * Anchor 8-byte account discriminator for Pump.fun `BondingCurve` accounts.
 * sha256("account:BondingCurve")[0..8]
 */
export const PUMP_BONDING_CURVE_DISCRIMINATOR = Buffer.from([
  0x17, 0xb7, 0xf8, 0x37, 0x60, 0xd8, 0xac, 0x60,
]);

/** Standard Pump.fun initial real token reserves: 793,100,000 tokens (6 decimals). */
export const PUMP_INITIAL_REAL_TOKEN_RESERVES = 793_100_000_000_000n;

/** Standard Pump.fun graduation target in real SOL reserves: ~85 SOL. */
export const PUMP_GRADUATION_SOL_TARGET_LAMPORTS = 85_000_000_000n;

export interface PumpBondingCurveState {
  exists: boolean;
  bondingCurveAddress: PublicKey;
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
  /** Completion progress from 0 to 100. */
  completionPct: number;
  /** True only if this token has an active, ungraduated Pump.fun bonding curve. */
  isUngraduatedPumpToken: boolean;
}

export function derivePumpBondingCurvePda(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), mint.toBuffer()],
    PUMP_FUN_PROGRAM_ID
  );
  return pda;
}

/**
 * Parses raw on-chain account bytes of a Pump.fun BondingCurve account.
 * Layout:
 * - [0..8)   discriminator (8 bytes)
 * - [8..16)  virtual_token_reserves (u64 LE)
 * - [16..24) virtual_sol_reserves (u64 LE)
 * - [24..32) real_token_reserves (u64 LE)
 * - [32..40) real_sol_reserves (u64 LE)
 * - [40..48) token_total_supply (u64 LE)
 * - [48]     complete (u8 bool)
 */
export function parseBondingCurveAccountData(
  data: Uint8Array,
  bondingCurveAddress: PublicKey
): PumpBondingCurveState {
  const buf = Buffer.from(data);
  if (buf.length < 49) {
    throw new Error(`Invalid Pump.fun bonding curve account length: ${buf.length}`);
  }

  const virtualTokenReserves = buf.readBigUInt64LE(8);
  const virtualSolReserves = buf.readBigUInt64LE(16);
  const realTokenReserves = buf.readBigUInt64LE(24);
  const realSolReserves = buf.readBigUInt64LE(32);
  const tokenTotalSupply = buf.readBigUInt64LE(40);
  const complete = buf.readUInt8(48) === 1;

  let completionPct: number;
  if (complete) {
    completionPct = 100;
  } else {
    // Primary calculation: fraction of initial 793.1M real token reserves sold
    let tokenBasedPct = 0;
    if (realTokenReserves <= PUMP_INITIAL_REAL_TOKEN_RESERVES) {
      const sold = PUMP_INITIAL_REAL_TOKEN_RESERVES - realTokenReserves;
      tokenBasedPct = Number((sold * 10_000n) / PUMP_INITIAL_REAL_TOKEN_RESERVES) / 100;
    }

    // Secondary calculation: fraction of 85 SOL real reserves raised
    const solBasedPct =
      Number((realSolReserves * 10_000n) / PUMP_GRADUATION_SOL_TARGET_LAMPORTS) / 100;

    // Conservative guard: trigger on whichever metric is closer to graduation
    completionPct = Math.min(100, Math.max(0, Math.max(tokenBasedPct, solBasedPct)));
  }

  return {
    exists: true,
    bondingCurveAddress,
    virtualTokenReserves,
    virtualSolReserves,
    realTokenReserves,
    realSolReserves,
    tokenTotalSupply,
    complete,
    completionPct,
    isUngraduatedPumpToken: !complete,
  };
}

/**
 * Queries Solana RPC for the token's Pump.fun bonding curve account state.
 * Returns `exists: false` if the token is not a Pump.fun curve token.
 */
export async function fetchPumpBondingCurveState(
  connection: Connection,
  tokenMint: PublicKey
): Promise<PumpBondingCurveState> {
  const bondingCurveAddress = derivePumpBondingCurvePda(tokenMint);
  const accountInfo = await connection.getAccountInfo(bondingCurveAddress, "confirmed");

  if (!accountInfo || !accountInfo.owner.equals(PUMP_FUN_PROGRAM_ID)) {
    return {
      exists: false,
      bondingCurveAddress,
      virtualTokenReserves: 0n,
      virtualSolReserves: 0n,
      realTokenReserves: 0n,
      realSolReserves: 0n,
      tokenTotalSupply: 0n,
      complete: false,
      completionPct: 0,
      isUngraduatedPumpToken: false,
    };
  }

  return parseBondingCurveAccountData(accountInfo.data, bondingCurveAddress);
}

/**
 * Evaluates whether a position should be proactively closed due to imminent
 * Pump.fun -> PumpSwap graduation migration (>= thresholdPct, default 95%).
 */
export async function checkGraduationGuard(
  connection: Connection,
  tokenMint: PublicKey,
  thresholdPct: number
): Promise<{
  shouldExit: boolean;
  state: PumpBondingCurveState;
  reason?: string;
}> {
  const state = await fetchPumpBondingCurveState(connection, tokenMint);

  if (!state.exists || !state.isUngraduatedPumpToken) {
    return { shouldExit: false, state };
  }

  if (state.completionPct >= thresholdPct) {
    return {
      shouldExit: true,
      state,
      reason: `Pump.fun bonding curve at ${state.completionPct.toFixed(2)}% (>= ${thresholdPct}% guard threshold)`,
    };
  }

  return { shouldExit: false, state };
}
