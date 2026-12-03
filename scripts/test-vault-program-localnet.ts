import assert from "assert";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import {
  METEORA_DLMM_PROGRAM_ID,
  buildCloseVaultTokenAccountIx,
  buildInitConfigIx,
  buildInitPositionVaultIx,
  buildMeteoraVaultCpiIx,
  buildSettleSolToOwnerIx,
  buildSweepTokenToOwnerIx,
  deriveConfigPda,
  derivePositionVaultPda,
} from "../src/services/vaultProgram";

const RPC_URL = process.env.TEST_RPC_URL ?? "http://127.0.0.1:8899";
const PROGRAM_ID = new PublicKey(process.env.VAULT_PROGRAM_ID!);

async function expectTxFail(label: string, fn: () => Promise<string>): Promise<void> {
  try {
    const sig = await fn();
    throw new Error(`Expected failure for [${label}], but succeeded with ${sig}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("Expected failure")) throw err;
    console.log(`  PASS (rejected as expected): ${label}`);
  }
}

async function main() {
  const conn = new Connection(RPC_URL, "confirmed");
  const authority = Keypair.generate();
  const keeper = Keypair.generate();
  const keeper2 = Keypair.generate();
  const keeper3 = Keypair.generate();
  const treasury = Keypair.generate();
  const userOwner = Keypair.generate();
  const attacker = Keypair.generate();
  const fakePosition = Keypair.generate().publicKey;
  const fakeLbPair = Keypair.generate().publicKey;

  // Fund test actors on localnet
  for (const kp of [authority, keeper, userOwner, attacker]) {
    const sig = await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
  }

  // Create test SPL token mint
  const tokenMint = await createMint(conn, authority, authority.publicKey, null, 6);

  console.log("=== LIVE SOLANA SBF RUNTIME TESTS FOR pump_zap_vault ===");

  // 1. InitConfig rejects fee_bps > 200 (hard-capped 2% ceiling)
  await expectTxFail("InitConfig rejects fee_bps = 250 (> 200 hard cap)", async () => {
    const tx = new Transaction().add(
      buildInitConfigIx({
        programId: PROGRAM_ID,
        authority: authority.publicKey,
        keepers: [keeper.publicKey, keeper2.publicKey, keeper3.publicKey],
        treasury: treasury.publicKey,
        feeBps: 250,
      })
    );
    return sendAndConfirmTransaction(conn, tx, [authority]);
  });

  // 2. InitConfig succeeds with fee_bps = 100 (1.0%)
  {
    const tx = new Transaction().add(
      buildInitConfigIx({
        programId: PROGRAM_ID,
        authority: authority.publicKey,
        keepers: [keeper.publicKey, keeper2.publicKey, keeper3.publicKey],
        treasury: treasury.publicKey,
        feeBps: 100,
      })
    );
    await sendAndConfirmTransaction(conn, tx, [authority]);
    const [cfgPda] = deriveConfigPda(PROGRAM_ID);
    const info = await conn.getAccountInfo(cfgPda);
    assert(info && info.data.subarray(0, 8).toString() === "ZAPCFG01", "Config discriminator mismatch");
    assert.strictEqual(info.data.readUInt16LE(168), 100);
    console.log("  PASS: InitConfig created 3-keeper Config PDA (fee_bps=100, size=" + info.data.length + "B)");
  }

  // 3. InitPositionVault rejects unauthorized attacker; succeeds for keeper
  await expectTxFail("InitPositionVault rejects unauthorized attacker", async () => {
    const tx = new Transaction().add(
      buildInitPositionVaultIx({
        programId: PROGRAM_ID,
        payer: attacker.publicKey,
        owner: userOwner.publicKey,
        position: fakePosition,
        lbPair: fakeLbPair,
        tokenMint,
        strategy: "BALANCED",
      })
    );
    return sendAndConfirmTransaction(conn, tx, [attacker]);
  });

  const [vaultPda] = derivePositionVaultPda(PROGRAM_ID, userOwner.publicKey, fakePosition);
  {
    const tx = new Transaction().add(
      buildInitPositionVaultIx({
        programId: PROGRAM_ID,
        payer: keeper.publicKey,
        owner: userOwner.publicKey,
        position: fakePosition,
        lbPair: fakeLbPair,
        tokenMint,
        strategy: "WICK",
      })
    );
    await sendAndConfirmTransaction(conn, tx, [keeper]);
    const info = await conn.getAccountInfo(vaultPda);
    assert(info && info.data.subarray(0, 8).toString() === "ZAPPOS01", "Vault discriminator mismatch");
    assert.strictEqual(info.data[136], 2); // WICK
    assert.strictEqual(info.data[138], 1); // OPEN
    console.log("  PASS: InitPositionVault bound PDA to userOwner (size=" + info.data.length + "B)");
  }

  // 4. Anti-Rug CPI Guard: rejects arbitrary program ID & unwhitelisted Meteora discriminator
  await expectTxFail("MeteoraCpi rejects non-Meteora program ID", async () => {
    const rogueIx = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [
        { pubkey: vaultPda, isSigner: true, isWritable: true },
        { pubkey: attacker.publicKey, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([2, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0]),
    });
    const tx = new Transaction().add(
      buildMeteoraVaultCpiIx({
        programId: PROGRAM_ID,
        caller: keeper.publicKey,
        owner: userOwner.publicKey,
        position: fakePosition,
        meteoraIx: rogueIx,
      })
    );
    return sendAndConfirmTransaction(conn, tx, [keeper]);
  });

  await expectTxFail("MeteoraCpi rejects unwhitelisted discriminator on Meteora", async () => {
    const badMeteoraIx = new TransactionInstruction({
      programId: METEORA_DLMM_PROGRAM_ID,
      keys: [
        { pubkey: fakePosition, isSigner: false, isWritable: true },
        { pubkey: vaultPda, isSigner: true, isWritable: true },
        { pubkey: attacker.publicKey, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
    });
    const tx = new Transaction().add(
      buildMeteoraVaultCpiIx({
        programId: PROGRAM_ID,
        caller: keeper.publicKey,
        owner: userOwner.publicKey,
        position: fakePosition,
        meteoraIx: badMeteoraIx,
      })
    );
    return sendAndConfirmTransaction(conn, tx, [keeper]);
  });

  // 5. Anti-Rug SOL Drain Guard: Keeper CANNOT redirect SOL to attacker
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: authority.publicKey,
        toPubkey: vaultPda,
        lamports: Math.round(0.2 * LAMPORTS_PER_SOL),
      })
    ),
    [authority]
  );

  await expectTxFail("SettleSolToOwner rejects rogue owner_dest (attacker)", async () => {
    const [cfgPda] = deriveConfigPda(PROGRAM_ID);
    const rogueIx = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: keeper.publicKey, isSigner: true, isWritable: false },
        { pubkey: cfgPda, isSigner: false, isWritable: false },
        { pubkey: vaultPda, isSigner: false, isWritable: true },
        { pubkey: attacker.publicKey, isSigner: false, isWritable: true }, // ROGUE DEST!
        { pubkey: treasury.publicKey, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([4, 0]),
    });
    return sendAndConfirmTransaction(conn, new Transaction().add(rogueIx), [keeper]);
  });

  // 6. Keeper Settlement: sends exact 1% fee to treasury & 99% strictly to userOwner
  {
    const ownerBefore = await conn.getBalance(userOwner.publicKey);
    const treasuryBefore = await conn.getBalance(treasury.publicKey);
    const tx = new Transaction().add(
      buildSettleSolToOwnerIx({
        programId: PROGRAM_ID,
        caller: keeper.publicKey,
        owner: userOwner.publicKey,
        position: fakePosition,
        treasury: treasury.publicKey,
        closeVault: false,
      })
    );
    await sendAndConfirmTransaction(conn, tx, [keeper]);
    const ownerDelta = (await conn.getBalance(userOwner.publicKey)) - ownerBefore;
    const treasuryDelta = (await conn.getBalance(treasury.publicKey)) - treasuryBefore;
    assert.strictEqual(treasuryDelta, Math.round(0.002 * LAMPORTS_PER_SOL)); // 1% of 0.2 SOL
    assert.strictEqual(ownerDelta, Math.round(0.198 * LAMPORTS_PER_SOL)); // 99% of 0.2 SOL
    console.log("  PASS: Keeper SettleSolToOwner sent 0.198 SOL -> owner, 0.002 SOL (1%) -> treasury");
  }

  // 7. Permissionless Owner Direct Self-Exit: 0% fee straight to userOwner!
  {
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: authority.publicKey,
          toPubkey: vaultPda,
          lamports: Math.round(0.1 * LAMPORTS_PER_SOL),
        })
      ),
      [authority]
    );
    const treasuryBefore = await conn.getBalance(treasury.publicKey);
    const ownerBefore = await conn.getBalance(userOwner.publicKey);
    const tx = new Transaction().add(
      buildSettleSolToOwnerIx({
        programId: PROGRAM_ID,
        caller: userOwner.publicKey,
        owner: userOwner.publicKey,
        position: fakePosition,
        treasury: treasury.publicKey,
        closeVault: false,
      })
    );
    await sendAndConfirmTransaction(conn, tx, [userOwner]);
    const treasuryDelta = (await conn.getBalance(treasury.publicKey)) - treasuryBefore;
    const ownerDelta = (await conn.getBalance(userOwner.publicKey)) - ownerBefore;
    assert.strictEqual(treasuryDelta, 0); // 0% fee on direct owner self-exit!
    // Owner paid 5000 lamport tx fee, received full 0.1 SOL
    assert.strictEqual(ownerDelta, Math.round(0.1 * LAMPORTS_PER_SOL) - 5000);
    console.log("  PASS: Direct owner self-settle received 100% (0% protocol fee)");
  }

  // 8. SPL Token Sweep Anti-Rug Test: rejects attacker ATA, succeeds to owner ATA
  {
    const vaultAta = await getOrCreateAssociatedTokenAccount(
      conn,
      authority,
      tokenMint,
      vaultPda,
      true
    );
    const ownerAta = await getOrCreateAssociatedTokenAccount(
      conn,
      authority,
      tokenMint,
      userOwner.publicKey
    );
    const attackerAta = await getOrCreateAssociatedTokenAccount(
      conn,
      authority,
      tokenMint,
      attacker.publicKey
    );
    await mintTo(conn, authority, tokenMint, vaultAta.address, authority, 5_000_000n);

    await expectTxFail("SweepTokenToOwner rejects sweeping tokens to attacker ATA", async () => {
      const tx = new Transaction().add(
        buildSweepTokenToOwnerIx({
          programId: PROGRAM_ID,
          caller: keeper.publicKey,
          owner: userOwner.publicKey,
          position: fakePosition,
          vaultAta: vaultAta.address,
          ownerAta: attackerAta.address, // ROGUE ATA!
          tokenMint,
          tokenProgramId: TOKEN_PROGRAM_ID,
          amountRaw: 0n,
          decimals: 6,
        })
      );
      return sendAndConfirmTransaction(conn, tx, [keeper]);
    });

    const tx = new Transaction().add(
      buildSweepTokenToOwnerIx({
        programId: PROGRAM_ID,
        caller: keeper.publicKey,
        owner: userOwner.publicKey,
        position: fakePosition,
        vaultAta: vaultAta.address,
        ownerAta: ownerAta.address,
        tokenMint,
        tokenProgramId: TOKEN_PROGRAM_ID,
        amountRaw: 0n,
        decimals: 6,
      })
    );
    await sendAndConfirmTransaction(conn, tx, [keeper]);
    const ownerTok = await getAccount(conn, ownerAta.address);
    const vaultTok = await getAccount(conn, vaultAta.address);
    assert.strictEqual(ownerTok.amount, 5_000_000n);
    assert.strictEqual(vaultTok.amount, 0n);
    console.log("  PASS: SweepTokenToOwner transferred 5,000,000 raw tokens strictly to owner ATA");

    // 9. CloseVaultTokenAccount anti-rug test: rejects attacker dest, succeeds to userOwner!
    await expectTxFail("CloseVaultTokenAccount rejects attacker rent destination", async () => {
      const badTx = new Transaction().add(
        buildCloseVaultTokenAccountIx({
          programId: PROGRAM_ID,
          caller: keeper.publicKey,
          owner: userOwner.publicKey,
          position: fakePosition,
          vaultAta: vaultAta.address,
          lamportDest: attacker.publicKey,
          tokenProgramId: TOKEN_PROGRAM_ID,
        })
      );
      return sendAndConfirmTransaction(conn, badTx, [keeper]);
    });

    const ownerBeforeClose = await conn.getBalance(userOwner.publicKey);
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        buildCloseVaultTokenAccountIx({
          programId: PROGRAM_ID,
          caller: keeper.publicKey,
          owner: userOwner.publicKey,
          position: fakePosition,
          vaultAta: vaultAta.address,
          lamportDest: userOwner.publicKey,
          tokenProgramId: TOKEN_PROGRAM_ID,
        })
      ),
      [keeper]
    );
    assert((await conn.getBalance(userOwner.publicKey)) > ownerBeforeClose);
    console.log("  PASS: CloseVaultTokenAccount returned empty vault ATA rent strictly to userOwner");
  }

  console.log("=== ALL 9 ON-CHAIN SBF SECURITY & FUNCTIONAL TESTS PASSED ===");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
