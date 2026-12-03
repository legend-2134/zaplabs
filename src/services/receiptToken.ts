import {
  AuthorityType,
  ExtensionType,
  LENGTH_SIZE,
  TOKEN_2022_PROGRAM_ID,
  TYPE_SIZE,
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnCheckedInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getMint,
  getMintLen,
} from "@solana/spl-token";
import { createInitializeInstruction, pack, type TokenMetadata } from "@solana/spl-token-metadata";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  RECEIPT_TOKEN_DECIMALS,
  RECEIPT_TOTAL_SUPPLY_RAW,
  type AppConfig,
  type StrategyName,
} from "../config";

export interface ReceiptMintResult {
  receiptMint: PublicKey;
  recipientAta: PublicKey;
  signature: string;
  name: string;
  symbol: string;
  uri: string;
}

export function formatReceiptTokenLabels(
  tokenSymbol: string,
  strategy: StrategyName,
  publicBaseUrl: string,
  receiptMintAddress: string
): { name: string; symbol: string; uri: string } {
  const cleanSymbol = tokenSymbol.replace(/^\$/, "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 12) || "TOKEN";
  const name = `ZapLP: $${cleanSymbol} (${strategy})`.slice(0, 32);
  const symbol = `zLP-${cleanSymbol}`.slice(0, 10);
  const uri = `${publicBaseUrl.replace(/\/+$/, "")}/metadata/${receiptMintAddress}.json`;
  return { name, symbol, uri };
}

/**
 * Creates a brand-new Token-2022 Receipt Mint with inline `MetadataPointer` and
 * `TokenMetadata` extensions (zero Metaplex accounts!), mints exactly `100.00`
 * (raw `10000`, decimals `2`) receipt tokens directly to `recipientWallet`,
 * and revokes mint authority — all inside ONE single atomic transaction.
 */
export async function mintReceiptTokenAtomic(
  connection: Connection,
  config: AppConfig,
  params: {
    payerAndAuthority: Keypair;
    recipientWallet: PublicKey;
    tokenSymbol: string;
    strategy: StrategyName;
    positionPubkey: PublicKey;
  }
): Promise<ReceiptMintResult> {
  const mintKeypair = Keypair.generate();
  const receiptMint = mintKeypair.publicKey;
  const labels = formatReceiptTokenLabels(
    params.tokenSymbol,
    params.strategy,
    config.publicBaseUrl,
    receiptMint.toBase58()
  );

  const recipientAta = getAssociatedTokenAddressSync(
    receiptMint,
    params.recipientWallet,
    true,
    TOKEN_2022_PROGRAM_ID
  );

  if (config.dryRun) {
    const simSig = `DRYRUN_MINT_RECEIPT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[receipt][DRY_RUN] Minted 100.00 ${labels.symbol} (${receiptMint.toBase58()}) -> ${params.recipientWallet.toBase58()}`
    );
    return {
      receiptMint,
      recipientAta,
      signature: simSig,
      ...labels,
    };
  }

  const metadata: TokenMetadata = {
    updateAuthority: params.payerAndAuthority.publicKey,
    mint: receiptMint,
    name: labels.name,
    symbol: labels.symbol,
    uri: labels.uri,
    additionalMetadata: [
      ["strategy", params.strategy],
      ["position", params.positionPubkey.toBase58()],
    ],
  };

  // Account creation space MUST equal the base mint + MetadataPointer extension only;
  // lamports MUST cover the final reallocated size (base + TLV TokenMetadata extension).
  const mintLen = getMintLen([ExtensionType.MetadataPointer]);
  const metadataExtensionLen = TYPE_SIZE + LENGTH_SIZE + pack(metadata).length;
  const totalRentLamports = await connection.getMinimumBalanceForRentExemption(
    mintLen + metadataExtensionLen
  );

  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: config.computeUnitLimit }));
  if (config.priorityFeeMicroLamports > 0) {
    tx.add(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: config.priorityFeeMicroLamports,
      })
    );
  }

  // 1. Create Mint Account owned by Token-2022 program with full rent for inline metadata
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: params.payerAndAuthority.publicKey,
      newAccountPubkey: receiptMint,
      space: mintLen,
      lamports: totalRentLamports,
      programId: TOKEN_2022_PROGRAM_ID,
    })
  );

  // 2. Point MetadataPointer to the mint itself (inline metadata, no external Metaplex PDA)
  tx.add(
    createInitializeMetadataPointerInstruction(
      receiptMint,
      params.payerAndAuthority.publicKey,
      receiptMint,
      TOKEN_2022_PROGRAM_ID
    )
  );

  // 3. Initialize Mint (2 decimals, mint authority = strategy wallet, freeze authority = null)
  tx.add(
    createInitializeMintInstruction(
      receiptMint,
      RECEIPT_TOKEN_DECIMALS,
      params.payerAndAuthority.publicKey,
      null,
      TOKEN_2022_PROGRAM_ID
    )
  );

  // 4. Initialize inline TokenMetadata extension (reallocates account atomically)
  tx.add(
    createInitializeInstruction({
      programId: TOKEN_2022_PROGRAM_ID,
      metadata: receiptMint,
      updateAuthority: params.payerAndAuthority.publicKey,
      mint: receiptMint,
      mintAuthority: params.payerAndAuthority.publicKey,
      name: labels.name,
      symbol: labels.symbol,
      uri: labels.uri,
    })
  );

  // 5. Create Recipient Token-2022 ATA (idempotent)
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(
      params.payerAndAuthority.publicKey,
      recipientAta,
      params.recipientWallet,
      receiptMint,
      TOKEN_2022_PROGRAM_ID
    )
  );

  // 6. Mint exactly 100.00 (10000 raw) Receipt Tokens directly to senderWallet
  tx.add(
    createMintToInstruction(
      receiptMint,
      recipientAta,
      params.payerAndAuthority.publicKey,
      BigInt(RECEIPT_TOTAL_SUPPLY_RAW),
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );

  // 7. Permanently revoke MintTokens authority so supply is strictly capped at 100.00
  tx.add(
    createSetAuthorityInstruction(
      receiptMint,
      params.payerAndAuthority.publicKey,
      AuthorityType.MintTokens,
      null,
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );

  const signature = await sendAndConfirmTransaction(
    connection,
    tx,
    [params.payerAndAuthority, mintKeypair],
    { commitment: "confirmed", maxRetries: 3 }
  );

  return {
    receiptMint,
    recipientAta,
    signature,
    ...labels,
  };
}

/**
 * Burns received Token-2022 receipt tokens held in the strategy wallet's ATA.
 */
export async function burnReceiptTokens(
  connection: Connection,
  config: AppConfig,
  params: {
    receiptMint: PublicKey;
    ownerKeypair: Keypair;
    rawAmount: bigint;
  }
): Promise<string> {
  if (config.dryRun) {
    const simSig = `DRYRUN_BURN_RECEIPT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[receipt][DRY_RUN] Burned ${params.rawAmount.toString()} raw of ${params.receiptMint.toBase58()}`
    );
    return simSig;
  }

  const ownerAta = getAssociatedTokenAddressSync(
    params.receiptMint,
    params.ownerKeypair.publicKey,
    true,
    TOKEN_2022_PROGRAM_ID
  );

  const tx = new Transaction();
  if (config.priorityFeeMicroLamports > 0) {
    tx.add(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: config.priorityFeeMicroLamports,
      })
    );
  }
  tx.add(
    createBurnCheckedInstruction(
      ownerAta,
      params.receiptMint,
      params.ownerKeypair.publicKey,
      params.rawAmount,
      RECEIPT_TOKEN_DECIMALS,
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );

  return sendAndConfirmTransaction(connection, tx, [params.ownerKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

/**
 * Returns received Token-2022 receipt tokens back to `senderWallet` (used after `.99` fee harvest
 * so the user's LP position remains completely open).
 */
export async function returnReceiptTokensToSender(
  connection: Connection,
  config: AppConfig,
  params: {
    receiptMint: PublicKey;
    strategyKeypair: Keypair;
    recipientWallet: PublicKey;
    rawAmount: bigint;
  }
): Promise<string> {
  if (config.dryRun) {
    const simSig = `DRYRUN_RETURN_RECEIPT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    console.log(
      `[receipt][DRY_RUN] Returned ${params.rawAmount.toString()} raw of ${params.receiptMint.toBase58()} -> ${params.recipientWallet.toBase58()}`
    );
    return simSig;
  }

  const sourceAta = getAssociatedTokenAddressSync(
    params.receiptMint,
    params.strategyKeypair.publicKey,
    true,
    TOKEN_2022_PROGRAM_ID
  );
  const destAta = getAssociatedTokenAddressSync(
    params.receiptMint,
    params.recipientWallet,
    true,
    TOKEN_2022_PROGRAM_ID
  );

  const tx = new Transaction();
  if (config.priorityFeeMicroLamports > 0) {
    tx.add(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: config.priorityFeeMicroLamports,
      })
    );
  }
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(
      params.strategyKeypair.publicKey,
      destAta,
      params.recipientWallet,
      params.receiptMint,
      TOKEN_2022_PROGRAM_ID
    ),
    createTransferCheckedInstruction(
      sourceAta,
      params.receiptMint,
      destAta,
      params.strategyKeypair.publicKey,
      params.rawAmount,
      RECEIPT_TOKEN_DECIMALS,
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );

  return sendAndConfirmTransaction(connection, tx, [params.strategyKeypair], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

/**
 * Reads the live on-chain remaining supply of a Token-2022 receipt mint.
 */
export async function getOnChainReceiptSupply(
  connection: Connection,
  receiptMint: PublicKey
): Promise<bigint> {
  const mintInfo = await getMint(connection, receiptMint, "confirmed", TOKEN_2022_PROGRAM_ID);
  return mintInfo.supply;
}
