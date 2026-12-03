import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { RECEIPT_TOTAL_SUPPLY_RAW, loadConfig } from "../src/config";
import { ZapDatabase } from "../src/db/schema";
import { mintReceiptTokenAtomic } from "../src/services/receiptToken";

const FARTCOIN_MINT = "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump";
const FARTCOIN_POOL = "6wJ7W3oHj7ex6MVFp2o26NSof3aey7U8Brs8E371WCXA";
const FARTCOIN_IMAGE =
  "https://ipfs.io/ipfs/QmQr3Fz4h1etNsF7oLGMRHiCzhB5y9a7GjyodnF7zLHK1g";

async function main(): Promise<void> {
  const recipientArg = process.argv[2]?.trim();
  if (!recipientArg) {
    console.error("Usage: bun run scripts/test-phone-visibility.ts <PHONE_WALLET_PUBKEY>");
    process.exit(1);
  }

  const recipientWallet = new PublicKey(recipientArg);
  const config = loadConfig();
  const connection = new Connection(config.solanaRpcUrl, "confirmed");
  const db = new ZapDatabase(config.sqliteDbPath);
  const strategy = config.strategies.BALANCED;
  const dummyPositionPubkey = Keypair.generate().publicKey;

  console.log("=====================================================================");
  console.log("  Pump.fun Mobile App Token-2022 Visibility Test");
  console.log("=====================================================================");
  console.log(`  Recipient   : ${recipientWallet.toBase58()}`);
  console.log(`  Payer       : ${strategy.address} (${strategy.handle})`);
  console.log(`  Metadata HQ : ${config.publicBaseUrl}`);
  console.log("=====================================================================\n");

  const receipt = await mintReceiptTokenAtomic(connection, config, {
    payerAndAuthority: strategy.keypair,
    recipientWallet,
    tokenSymbol: "TEST",
    strategy: "BALANCED",
    positionPubkey: dummyPositionPubkey,
  });

  // Insert metadata record into SQLite so /metadata/:mint.json serves Fartcoin's image publicly,
  // marked CLOSED (not OPEN) so the background monitor ignores this synthetic visibility test.
  db.insertPosition({
    receipt_mint: receipt.receiptMint.toBase58(),
    position_pubkey: dummyPositionPubkey.toBase58(),
    pool_address: FARTCOIN_POOL,
    strategy: "BALANCED",
    strategy_wallet: strategy.address,
    owner_wallet: recipientWallet.toBase58(),
    token_mint: FARTCOIN_MINT,
    token_symbol: "TEST",
    token_name: "ZapLP Phone Visibility Test",
    token_image: FARTCOIN_IMAGE,
    token_decimals: 6,
    token_program_id: TOKEN_PROGRAM_ID.toBase58(),
    is_token_x: true,
    lower_bin_id: 65,
    upper_bin_id: 133,
    entry_active_bin_id: 88,
    entry_token_amount: "0",
    entry_sol_value: 0,
    initial_receipt_supply: RECEIPT_TOTAL_SUPPLY_RAW,
    entry_signature: `PHONE_VISIBILITY_TEST_${Date.now()}`,
    open_tx_signature: receipt.signature,
  });

  db.db
    .prepare("UPDATE positions SET status = 'CLOSED', remaining_receipt_supply = 10000 WHERE receipt_mint = ?")
    .run(receipt.receiptMint.toBase58());

  db.close();

  console.log("[OK] Minted 100.00 zLP-TEST Token-2022 Receipt!");
  console.log(`  Receipt Mint : ${receipt.receiptMint.toBase58()}`);
  console.log(`  Recipient ATA: ${receipt.recipientAta.toBase58()}`);
  console.log(`  Name / Sym   : ${receipt.name} / ${receipt.symbol}`);
  console.log(`  Metadata URI : ${receipt.uri}`);
  console.log(`  Tx Signature : ${receipt.signature}`);
  console.log(`  Solscan      : https://solscan.io/tx/${receipt.signature}`);
  console.log("\nVerifying live HTTPS metadata endpoint...");

  const metaRes = await fetch(receipt.uri);
  console.log(`  HTTP Status  : ${metaRes.status}`);
  console.log("  Metadata JSON:", await metaRes.text());
}

main().catch((err) => {
  console.error("[test-phone-visibility] Failed:", err);
  process.exit(1);
});
