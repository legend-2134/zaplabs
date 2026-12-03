import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import type { StrategyName } from "../config";

export const METEORA_DLMM_PROGRAM_ID = new PublicKey(
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"
);

export const VAULT_MAX_FEE_BPS = 200;

const WHITELISTED_METEORA_DISCS = new Set<string>([
  "219,192,234,71,190,191,102,80", // initialize_position
  "46,82,125,146,85,141,228,153",  // initialize_position_pda
  "7,3,150,127,148,40,61,200",     // add_liquidity_by_strategy
  "3,221,149,218,111,141,118,213", // add_liquidity_by_strategy2
  "169,32,79,137,136,232,70,137",  // claim_fee
  "112,191,101,171,28,144,127,187",// claim_fee2
  "26,82,102,152,240,74,105,26",   // remove_liquidity_by_range
  "204,2,195,145,53,145,145,205",  // remove_liquidity_by_range2
  "10,51,61,35,112,105,24,85",     // remove_all_liquidity
  "123,134,81,0,49,68,98,98",      // close_position
  "174,90,35,115,186,40,147,226",  // close_position2
  "59,124,212,118,91,152,110,157", // close_position_if_empty
]);

const INIT_POSITION_DISCS = new Set<string>([
  "219,192,234,71,190,191,102,80",
  "46,82,125,146,85,141,228,153",
]);

export function isWhitelistedMeteoraVaultIx(ix: TransactionInstruction): boolean {
  if (!ix.programId.equals(METEORA_DLMM_PROGRAM_ID) || ix.data.length < 8) return false;
  const key = Array.from(ix.data.subarray(0, 8)).join(",");
  return WHITELISTED_METEORA_DISCS.has(key);
}

export function strategyToVaultCode(strategy: StrategyName): number {
  if (strategy === "BALANCED") return 0;
  if (strategy === "UPONLY") return 1;
  return 2; // WICK
}

export function deriveConfigPda(programId: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from("cfg")], programId);
}

export function derivePositionVaultPda(
  programId: PublicKey,
  owner: PublicKey,
  position: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("pos"), owner.toBuffer(), position.toBuffer()],
    programId
  );
}

/** Ix 0: InitConfig (3 keepers: @zaplp, @uponlylp, @wicklp) */
export function buildInitConfigIx(params: {
  programId: PublicKey;
  authority: PublicKey;
  keepers: [PublicKey, PublicKey, PublicKey];
  treasury: PublicKey;
  feeBps: number;
}): TransactionInstruction {
  const [configPda] = deriveConfigPda(params.programId);
  const data = Buffer.alloc(3);
  data.writeUInt8(0, 0);
  data.writeUInt16LE(params.feeBps, 1);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.authority, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: params.keepers[0], isSigner: false, isWritable: false },
      { pubkey: params.keepers[1], isSigner: false, isWritable: false },
      { pubkey: params.keepers[2], isSigner: false, isWritable: false },
      { pubkey: params.treasury, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/** Ix 1: UpdateConfig */
export function buildUpdateConfigIx(params: {
  programId: PublicKey;
  authority: PublicKey;
  newKeepers: [PublicKey, PublicKey, PublicKey];
  newTreasury: PublicKey;
  newAuthority: PublicKey;
  feeBps: number;
}): TransactionInstruction {
  const [configPda] = deriveConfigPda(params.programId);
  const data = Buffer.alloc(3);
  data.writeUInt8(1, 0);
  data.writeUInt16LE(params.feeBps, 1);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.authority, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: params.newKeepers[0], isSigner: false, isWritable: false },
      { pubkey: params.newKeepers[1], isSigner: false, isWritable: false },
      { pubkey: params.newKeepers[2], isSigner: false, isWritable: false },
      { pubkey: params.newTreasury, isSigner: false, isWritable: false },
      { pubkey: params.newAuthority, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/** Ix 2: InitPositionVault */
export function buildInitPositionVaultIx(params: {
  programId: PublicKey;
  payer: PublicKey;
  owner: PublicKey;
  position: PublicKey;
  lbPair: PublicKey;
  tokenMint: PublicKey;
  strategy: StrategyName;
}): TransactionInstruction {
  const [configPda] = deriveConfigPda(params.programId);
  const [vaultPda] = derivePositionVaultPda(params.programId, params.owner, params.position);

  const data = Buffer.alloc(1 + 1 + 32 * 4);
  data.writeUInt8(2, 0);
  data.writeUInt8(strategyToVaultCode(params.strategy), 1);
  params.owner.toBuffer().copy(data, 2);
  params.position.toBuffer().copy(data, 34);
  params.lbPair.toBuffer().copy(data, 66);
  params.tokenMint.toBuffer().copy(data, 98);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.payer, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/** Ix 3: Wrap a whitelisted Meteora DLMM instruction so `vaultPda` signs via CPI */
export function buildMeteoraVaultCpiIx(params: {
  programId: PublicKey;
  caller: PublicKey;
  owner: PublicKey;
  position: PublicKey;
  meteoraIx: TransactionInstruction;
}): TransactionInstruction {
  const [configPda] = deriveConfigPda(params.programId);
  const [vaultPda] = derivePositionVaultPda(params.programId, params.owner, params.position);

  const data = Buffer.concat([Buffer.from([3]), Buffer.from(params.meteoraIx.data)]);
  const callerNeedsWritable = params.meteoraIx.keys.some(
    (k) => k.pubkey.equals(params.caller) && k.isWritable
  );

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: callerNeedsWritable },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: params.meteoraIx.programId, isSigner: false, isWritable: false },
      ...params.meteoraIx.keys.map((k) => ({
        pubkey: k.pubkey,
        // Vault PDA signs inside the program via invoke_signed, never at top level
        isSigner: k.pubkey.equals(vaultPda) ? false : k.isSigner,
        isWritable: k.isWritable,
      })),
    ],
    data,
  });
}

/** Ix 4: SettleSolToOwner */
export function buildSettleSolToOwnerIx(params: {
  programId: PublicKey;
  caller: PublicKey;
  owner: PublicKey;
  position: PublicKey;
  treasury: PublicKey;
  closeVault: boolean;
}): TransactionInstruction {
  const [configPda] = deriveConfigPda(params.programId);
  const [vaultPda] = derivePositionVaultPda(params.programId, params.owner, params.position);
  const data = Buffer.from([4, params.closeVault ? 1 : 0]);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: params.owner, isSigner: false, isWritable: true },
      { pubkey: params.treasury, isSigner: false, isWritable: true },
    ],
    data,
  });
}

/** Ix 5: SweepTokenToOwner */
export function buildSweepTokenToOwnerIx(params: {
  programId: PublicKey;
  caller: PublicKey;
  owner: PublicKey;
  position: PublicKey;
  vaultAta: PublicKey;
  ownerAta: PublicKey;
  tokenMint: PublicKey;
  tokenProgramId: PublicKey;
  amountRaw?: bigint;
  decimals: number;
}): TransactionInstruction {
  const [configPda] = deriveConfigPda(params.programId);
  const [vaultPda] = derivePositionVaultPda(params.programId, params.owner, params.position);

  const data = Buffer.alloc(1 + 8 + 1);
  data.writeUInt8(5, 0);
  data.writeBigUInt64LE(params.amountRaw ?? 0n, 1);
  data.writeUInt8(params.decimals, 9);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: vaultPda, isSigner: false, isWritable: false },
      { pubkey: params.vaultAta, isSigner: false, isWritable: true },
      { pubkey: params.ownerAta, isSigner: false, isWritable: true },
      { pubkey: params.tokenMint, isSigner: false, isWritable: false },
      { pubkey: params.tokenProgramId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/** Ix 6: CloseVaultTokenAccount (unwraps WSOL or reclaims empty vault ATA strictly to vaultPda or owner) */
export function buildCloseVaultTokenAccountIx(params: {
  programId: PublicKey;
  caller: PublicKey;
  owner: PublicKey;
  position: PublicKey;
  vaultAta: PublicKey;
  lamportDest: PublicKey;
  tokenProgramId: PublicKey;
}): TransactionInstruction {
  const [configPda] = deriveConfigPda(params.programId);
  const [vaultPda] = derivePositionVaultPda(params.programId, params.owner, params.position);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: params.vaultAta, isSigner: false, isWritable: true },
      { pubkey: params.lamportDest, isSigner: false, isWritable: true },
      { pubkey: params.tokenProgramId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([6]),
  });
}

/**
 * Translates instructions generated by `@meteora-ag/dlmm` (with `user = vaultPda`) into
 * safe, keeper-funded + vault-PDA-signed instructions for `pump_zap_vault`:
 * - Strips ComputeBudget instructions (caller attaches its own).
 * - Rewrites ATA creation / WSOL wrap / binArray funder payers from `vaultPda` -> `keeper`.
 * - Wraps whitelisted Meteora instructions in `buildMeteoraVaultCpiIx` (rewriting `initialize_position` payer -> `keeper`).
 * - Wraps SPL `CloseAccount` (tag 9) on `vaultPda`'s WSOL ATA in `buildCloseVaultTokenAccountIx(..., lamportDest: vaultPda)`.
 */
export function translateMeteoraInstructionsForVault(params: {
  programId: PublicKey;
  keeper: PublicKey;
  owner: PublicKey;
  position: PublicKey;
  vaultPda: PublicKey;
  instructions: TransactionInstruction[];
}): {
  setupInstructions: TransactionInstruction[];
  vaultCpiInstructions: TransactionInstruction[];
} {
  const setupInstructions: TransactionInstruction[] = [];
  const vaultCpiInstructions: TransactionInstruction[] = [];

  for (const ix of params.instructions) {
    if (ix.programId.equals(ComputeBudgetProgram.programId)) {
      continue;
    }

    // ATA creation (payer at key[0]) -> rewrite payer to keeper
    if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      const keys = ix.keys.map((k, idx) =>
        idx === 0 && k.pubkey.equals(params.vaultPda)
          ? { pubkey: params.keeper, isSigner: true, isWritable: true }
          : k
      );
      setupInstructions.push(
        new TransactionInstruction({ programId: ix.programId, keys, data: ix.data })
      );
      continue;
    }

    // SystemProgram transfer (WSOL funding from vaultPda -> rewrite sender to keeper)
    if (ix.programId.equals(SystemProgram.programId)) {
      const keys = ix.keys.map((k, idx) =>
        idx === 0 && k.pubkey.equals(params.vaultPda)
          ? { pubkey: params.keeper, isSigner: true, isWritable: true }
          : k
      );
      setupInstructions.push(
        new TransactionInstruction({ programId: ix.programId, keys, data: ix.data })
      );
      continue;
    }

    // SPL Token / Token-2022 instructions (SyncNative tag=17 or CloseAccount tag=9)
    if (ix.programId.equals(TOKEN_PROGRAM_ID) || ix.programId.equals(TOKEN_2022_PROGRAM_ID)) {
      if (ix.data.length >= 1 && ix.data[0] === 9 && ix.keys.length >= 3) {
        // CloseAccount on vaultPda's WSOL ATA -> wrap in CloseVaultTokenAccount(dest = vaultPda)
        vaultCpiInstructions.push(
          buildCloseVaultTokenAccountIx({
            programId: params.programId,
            caller: params.keeper,
            owner: params.owner,
            position: params.position,
            vaultAta: ix.keys[0]!.pubkey,
            lamportDest: params.vaultPda,
            tokenProgramId: ix.programId,
          })
        );
      } else {
        setupInstructions.push(ix);
      }
      continue;
    }

    // Meteora DLMM instructions
    if (ix.programId.equals(METEORA_DLMM_PROGRAM_ID) && ix.data.length >= 8) {
      const discKey = Array.from(ix.data.subarray(0, 8)).join(",");
      if (WHITELISTED_METEORA_DISCS.has(discKey)) {
        const rewrittenKeys = INIT_POSITION_DISCS.has(discKey)
          ? ix.keys.map((k, idx) =>
              idx === 0 && k.pubkey.equals(params.vaultPda)
                ? { pubkey: params.keeper, isSigner: true, isWritable: true }
                : k
            )
          : ix.keys;
        const meteoraIx = new TransactionInstruction({
          programId: ix.programId,
          keys: rewrittenKeys,
          data: ix.data,
        });
        vaultCpiInstructions.push(
          buildMeteoraVaultCpiIx({
            programId: params.programId,
            caller: params.keeper,
            owner: params.owner,
            position: params.position,
            meteoraIx,
          })
        );
      } else {
        // Non-ownership setup ix (e.g., initializeBinArray / initializeBinArrayBitmapExtension):
        // rewrite funder signer from vaultPda -> keeper and run in setup tx!
        const keys = ix.keys.map((k) =>
          k.pubkey.equals(params.vaultPda) && k.isSigner
            ? { pubkey: params.keeper, isSigner: true, isWritable: k.isWritable }
            : k
        );
        setupInstructions.push(
          new TransactionInstruction({ programId: ix.programId, keys, data: ix.data })
        );
      }
      continue;
    }

    setupInstructions.push(ix);
  }

  return { setupInstructions, vaultCpiInstructions };
}
