/**
 * Moves vault-program control off the hot keeper key (red-team 2026-12-03, finding #2).
 *
 * Today the program upgrade authority, the on-chain config authority, keeper_0 and the treasury
 * are all the @zaplp hot key in .env. Whoever steals that key can upgrade the program and drain
 * every vault. This script:
 *   1. UpdateConfig: authority -> NEW_CONFIG_AUTHORITY, treasury -> NEW_TREASURY
 *      (keepers stay = the three strategy wallets; fee unchanged).
 *   2. Prints the `solana program set-upgrade-authority` command for NEW_UPGRADE_AUTHORITY
 *      (run it yourself; use a multisig/hardware key, or --final to make the program immutable).
 *
 * After step 1 you MUST set PROTOCOL_FEE_WALLET=<NEW_TREASURY> in .env and restart the engine,
 * otherwise SettleSolToOwner fails (the program checks treasury_dest == config treasury).
 *
 * Usage (dry run prints the plan; add --execute to send the UpdateConfig tx):
 *   NEW_CONFIG_AUTHORITY=<pubkey> NEW_TREASURY=<pubkey> NEW_UPGRADE_AUTHORITY=<pubkey> \
 *     bun run scripts/rotate-authorities.ts [--execute]
 */
import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { loadConfig } from "../src/config";

const execute = process.argv.includes("--execute");
const config = loadConfig();
const programId = new PublicKey(config.vaultProgramId);
const [configPda] = PublicKey.findProgramAddressSync([Buffer.from("cfg")], programId);

function need(name: string): PublicKey {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Set ${name}`);
  return new PublicKey(v);
}

const newAuthority = need("NEW_CONFIG_AUTHORITY");
const newTreasury = need("NEW_TREASURY");
const newUpgradeAuthority = need("NEW_UPGRADE_AUTHORITY");
const hot = config.strategies.BALANCED.keypair;

for (const [label, key] of [
  ["NEW_CONFIG_AUTHORITY", newAuthority],
  ["NEW_TREASURY", newTreasury],
  ["NEW_UPGRADE_AUTHORITY", newUpgradeAuthority],
] as const) {
  if (config.monitoredWallets.has(key.toBase58())) {
    throw new Error(`${label} must NOT be one of the engine's hot wallets (${key.toBase58()})`);
  }
}

const connection = new Connection(config.solanaRpcUrl, "confirmed");
const cfgAcc = await connection.getAccountInfo(configPda, "confirmed");
if (!cfgAcc) throw new Error(`Config PDA ${configPda.toBase58()} not found`);
const d = cfgAcc.data;
const pk = (o: number) => new PublicKey(d.subarray(o, o + 32));
const current = {
  authority: pk(8),
  keeper0: pk(40),
  keeper1: pk(72),
  keeper2: pk(104),
  treasury: pk(136),
  feeBps: d.readUInt16LE(168),
};
console.log("Current config:", Object.fromEntries(
  Object.entries(current).map(([k, v]) => [k, typeof v === "number" ? v : v.toBase58()])
));
if (!current.authority.equals(hot.publicKey)) {
  throw new Error(`Config authority is ${current.authority.toBase58()}, not the hot key — nothing to do here`);
}

const data = Buffer.alloc(3);
data[0] = 1; // UpdateConfig
data.writeUInt16LE(current.feeBps, 1);
const ix = new TransactionInstruction({
  programId,
  keys: [
    { pubkey: hot.publicKey, isSigner: true, isWritable: false },
    { pubkey: configPda, isSigner: false, isWritable: true },
    { pubkey: current.keeper0, isSigner: false, isWritable: false },
    { pubkey: current.keeper1, isSigner: false, isWritable: false },
    { pubkey: current.keeper2, isSigner: false, isWritable: false },
    { pubkey: newTreasury, isSigner: false, isWritable: false },
    { pubkey: newAuthority, isSigner: false, isWritable: false },
  ],
  data,
});

console.log(`\nPlan:
  1. UpdateConfig: authority ${current.authority.toBase58()} -> ${newAuthority.toBase58()}
                   treasury  ${current.treasury.toBase58()} -> ${newTreasury.toBase58()}
                   keepers + fee (${current.feeBps} bps) unchanged
  2. Then set PROTOCOL_FEE_WALLET=${newTreasury.toBase58()} in .env and restart pump-zap-lp
  3. Upgrade authority (run manually, signer = current hot key):
     solana program set-upgrade-authority ${programId.toBase58()} \\
       --new-upgrade-authority ${newUpgradeAuthority.toBase58()} \\
       --skip-new-upgrade-authority-signer-check \\
       --upgrade-authority <path-to-hot-key-json> --url ${config.solanaRpcUrl.replace(/api-key=[^&]+/, "api-key=***")}
     (or, once audited: solana program set-upgrade-authority ${programId.toBase58()} --final)`);

if (!execute) {
  console.log("\nDry run only. Re-run with --execute to send step 1.");
  process.exit(0);
}

const sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [hot], {
  commitment: "confirmed",
});
console.log(`\nUpdateConfig sent: ${sig}`);
