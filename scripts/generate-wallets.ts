import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

const WALLETS = [
  { envKey: "WALLET_BALANCED_PRIVATE_KEY", strategy: "BALANCED", handle: "@zaplp" },
  { envKey: "WALLET_UPONLY_PRIVATE_KEY", strategy: "UPONLY", handle: "@uponlylp" },
  { envKey: "WALLET_WICK_PRIVATE_KEY", strategy: "WICK", handle: "@wicklp" },
] as const;

function main(): void {
  console.log("=====================================================================");
  console.log("  Pump-Zap-LP Strategy Wallet Generator");
  console.log("=====================================================================\n");

  const envLines: string[] = [];

  for (const w of WALLETS) {
    const kp = Keypair.generate();
    const pubkey = kp.publicKey.toBase58();
    const privkey = bs58.encode(kp.secretKey);

    console.log(`${w.strategy} (${w.handle}):`);
    console.log(`  Public Address : ${pubkey}`);
    console.log(`  Private Key    : ${privkey}\n`);

    envLines.push(`${w.envKey}=${privkey}`);
  }

  console.log("---------------------------------------------------------------------");
  console.log("Copy these lines into your .env file (keep private keys secret!):");
  console.log("---------------------------------------------------------------------");
  for (const line of envLines) {
    console.log(line);
  }
  console.log("---------------------------------------------------------------------");
  console.log("Tip: Fund each wallet with ~0.1 SOL of bootstrap gas before mainnet launch.");
}

main();
