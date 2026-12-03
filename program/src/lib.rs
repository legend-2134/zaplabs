#![no_std]
#![allow(unexpected_cfgs)]

use pinocchio::{
    account_info::AccountInfo,
    cpi::slice_invoke_signed,
    entrypoint,
    instruction::{AccountMeta, Instruction, Seed, Signer},
    program_error::ProgramError,
    pubkey::{find_program_address, Pubkey},
    sysvars::{rent::Rent, Sysvar},
    ProgramResult,
};

entrypoint!(process_instruction);

#[cfg(target_os = "solana")]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unsafe {
        pinocchio::syscalls::abort();
    }
}

/// Hard-capped maximum protocol fee (200 bps = 2.00%). Even authority cannot exceed this.
pub const MAX_FEE_BPS: u16 = 200;

/// Account discriminators (zero-copy, fixed 8 bytes)
pub const CFG_DISC: [u8; 8] = *b"ZAPCFG01";
pub const POS_DISC: [u8; 8] = *b"ZAPPOS01";

/// Config PDA layout (176 bytes):
/// [0..8]:   disc ("ZAPCFG01")
/// [8..40]:  authority
/// [40..72]: keeper_0 (@zaplp)
/// [72..104]: keeper_1 (@uponlylp)
/// [104..136]: keeper_2 (@wicklp)
/// [136..168]: treasury
/// [168..170]: fee_bps (u16 LE, <= 200)
/// [170]:      bump (u8)
/// [171..176]: reserved
pub const CFG_SIZE: usize = 176;

/// PositionVault PDA layout (144 bytes):
/// [0..8]:   disc ("ZAPPOS01")
/// [8..40]:  owner (immutable Pump.fun user wallet)
/// [40..72]: position (Meteora PositionV2 pubkey)
/// [72..104]: lb_pair (Meteora LbPair pubkey)
/// [104..136]: token_mint
/// [136]:    strategy (0=BALANCED, 1=UPONLY, 2=WICK)
/// [137]:    bump
/// [138]:    status (1=OPEN, 2=CLOSED)
/// [139..144]: reserved
pub const POS_SIZE: usize = 144;

pub const STATUS_OPEN: u8 = 1;
pub const STATUS_CLOSED: u8 = 2;

/// Well-known Solana Program IDs (raw 32-byte pubkeys for zero base58 runtime bloat)
pub const SYSTEM_PROGRAM_ID: Pubkey = [0u8; 32];

/// SPL Token Program: TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA
pub const TOKEN_PROGRAM_ID: Pubkey = [
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133,
    237, 95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
];

/// SPL Token-2022 Program: TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb
pub const TOKEN_2022_PROGRAM_ID: Pubkey = [
    6, 221, 246, 225, 238, 117, 143, 222, 24, 66, 93, 188, 228, 108, 205, 218, 182, 26, 252, 77,
    131, 185, 13, 39, 254, 189, 249, 40, 216, 161, 139, 252,
];

/// Meteora DLMM Program: LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo
pub const METEORA_DLMM_PROGRAM_ID: Pubkey = [
    4, 233, 225, 47, 188, 132, 232, 38, 201, 50, 204, 233, 226, 100, 12, 206, 21, 89, 12, 28, 98,
    115, 176, 146, 87, 8, 186, 59, 133, 32, 176, 188,
];

/// Whitelisted Meteora DLMM 8-byte Anchor discriminators (verified from @meteora-ag/dlmm IDL)
const DISC_INIT_POSITION: [u8; 8] = [219, 192, 234, 71, 190, 191, 102, 80];
const DISC_INIT_POSITION_PDA: [u8; 8] = [46, 82, 125, 146, 85, 141, 228, 153];
const DISC_ADD_LIQ_V1: [u8; 8] = [7, 3, 150, 127, 148, 40, 61, 200];
const DISC_ADD_LIQ_V2: [u8; 8] = [3, 221, 149, 218, 111, 141, 118, 213];
const DISC_CLAIM_FEE_V1: [u8; 8] = [169, 32, 79, 137, 136, 232, 70, 137];
const DISC_CLAIM_FEE_V2: [u8; 8] = [112, 191, 101, 171, 28, 144, 127, 187];
const DISC_REMOVE_RANGE_V1: [u8; 8] = [26, 82, 102, 152, 240, 74, 105, 26];
const DISC_REMOVE_RANGE_V2: [u8; 8] = [204, 2, 195, 145, 53, 145, 145, 205];
const DISC_REMOVE_ALL: [u8; 8] = [10, 51, 61, 35, 112, 105, 24, 85];
const DISC_CLOSE_POS_V1: [u8; 8] = [123, 134, 81, 0, 49, 68, 98, 98];
const DISC_CLOSE_POS_V2: [u8; 8] = [174, 90, 35, 115, 186, 40, 147, 226];
const DISC_CLOSE_IF_EMPTY: [u8; 8] = [59, 124, 212, 118, 91, 152, 110, 157];

const MAX_CPI_ACCOUNTS: usize = 24;

/// Instruction router:
/// - `0`: InitConfig { fee_bps: u16 }
/// - `1`: UpdateConfig { fee_bps: u16 }
/// - `2`: InitPositionVault { strategy: u8, owner, position, lb_pair, token_mint }
/// - `3`: MeteoraCpi { raw_meteora_ix_data }
/// - `4`: SettleSolToOwner { close_vault: u8 }
/// - `5`: SweepTokenToOwner { amount: u64, decimals: u8 }
/// - `6`: CloseVaultTokenAccount (unwraps WSOL or reclaims empty vault ATA rent strictly to vault_pda or vault.owner)
pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let (&tag, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => ix_init_config(program_id, accounts, rest),
        1 => ix_update_config(program_id, accounts, rest),
        2 => ix_init_position_vault(program_id, accounts, rest),
        3 => ix_meteora_cpi(program_id, accounts, rest),
        4 => ix_settle_sol_to_owner(program_id, accounts, rest),
        5 => ix_sweep_token_to_owner(program_id, accounts, rest),
        6 => ix_close_vault_token_account(program_id, accounts),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

#[inline(always)]
fn read_pubkey(slice: &[u8], offset: usize) -> Pubkey {
    let mut out = [0u8; 32];
    out.copy_from_slice(&slice[offset..offset + 32]);
    out
}

#[inline(always)]
fn read_u16(slice: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([slice[offset], slice[offset + 1]])
}

#[inline(always)]
fn read_u64(slice: &[u8], offset: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&slice[offset..offset + 8]);
    u64::from_le_bytes(b)
}

#[inline(always)]
fn is_token_program(key: &Pubkey) -> bool {
    key == &TOKEN_PROGRAM_ID || key == &TOKEN_2022_PROGRAM_ID
}

fn is_authorized_keeper(cfg_data: &[u8], caller: &Pubkey) -> bool {
    let c = caller.as_slice();
    &cfg_data[40..72] == c || &cfg_data[72..104] == c || &cfg_data[104..136] == c
}

fn assert_token_account_owner(
    acc: &AccountInfo,
    allowed_a: &Pubkey,
    allowed_b: &Pubkey,
) -> ProgramResult {
    if !acc.is_owned_by(&TOKEN_PROGRAM_ID) && !acc.is_owned_by(&TOKEN_2022_PROGRAM_ID) {
        return Err(ProgramError::IllegalOwner);
    }
    let data = acc.try_borrow_data()?;
    if data.len() < 165 {
        return Err(ProgramError::InvalidAccountData);
    }
    let tok_owner = &data[32..64];
    if tok_owner != allowed_a.as_slice() && tok_owner != allowed_b.as_slice() {
        return Err(ProgramError::IllegalOwner);
    }
    Ok(())
}

fn create_pda_account(
    payer: &AccountInfo,
    pda: &AccountInfo,
    system_program: &AccountInfo,
    space: usize,
    program_id: &Pubkey,
    signers: &[Signer],
) -> ProgramResult {
    if system_program.key() != &SYSTEM_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let lamports = Rent::get()?.minimum_balance(space);

    let mut ix_data = [0u8; 52];
    ix_data[4..12].copy_from_slice(&lamports.to_le_bytes());
    ix_data[12..20].copy_from_slice(&(space as u64).to_le_bytes());
    ix_data[20..52].copy_from_slice(program_id);

    let metas = [
        AccountMeta::writable_signer(payer.key()),
        AccountMeta::writable_signer(pda.key()),
    ];
    let ix = Instruction {
        program_id: &SYSTEM_PROGRAM_ID,
        accounts: &metas,
        data: &ix_data,
    };
    slice_invoke_signed(&ix, &[payer, pda], signers)
}

/// Ix 0: InitConfig
/// Accounts: [0: authority (S,W), 1: config_pda (W), 2: keeper_0, 3: keeper_1, 4: keeper_2, 5: treasury, 6: system_program]
fn ix_init_config(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if accounts.len() < 7 || rest.len() < 2 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let authority = &accounts[0];
    let config_pda = &accounts[1];
    let keeper_0 = &accounts[2];
    let keeper_1 = &accounts[3];
    let keeper_2 = &accounts[4];
    let treasury = &accounts[5];
    let system_program = &accounts[6];

    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let fee_bps = read_u16(rest, 0);
    if fee_bps > MAX_FEE_BPS {
        return Err(ProgramError::InvalidArgument);
    }

    let (expected_pda, bump) = find_program_address(&[b"cfg"], program_id);
    if config_pda.key() != &expected_pda {
        return Err(ProgramError::InvalidSeeds);
    }
    if config_pda.lamports() > 0 && config_pda.data_len() > 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    let bump_slice = [bump];
    let seeds = [Seed::from(b"cfg"), Seed::from(&bump_slice)];
    let signer = [Signer::from(&seeds)];
    create_pda_account(authority, config_pda, system_program, CFG_SIZE, program_id, &signer)?;

    let mut d = config_pda.try_borrow_mut_data()?;
    d[0..8].copy_from_slice(&CFG_DISC);
    d[8..40].copy_from_slice(authority.key());
    d[40..72].copy_from_slice(keeper_0.key());
    d[72..104].copy_from_slice(keeper_1.key());
    d[104..136].copy_from_slice(keeper_2.key());
    d[136..168].copy_from_slice(treasury.key());
    d[168..170].copy_from_slice(&fee_bps.to_le_bytes());
    d[170] = bump;
    Ok(())
}

/// Ix 1: UpdateConfig
/// Accounts: [0: authority (S), 1: config_pda (W), 2: keeper_0, 3: keeper_1, 4: keeper_2, 5: treasury, 6: new_authority]
fn ix_update_config(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if accounts.len() < 7 || rest.len() < 2 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let authority = &accounts[0];
    let config_pda = &accounts[1];

    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !config_pda.is_owned_by(program_id) {
        return Err(ProgramError::IllegalOwner);
    }
    let fee_bps = read_u16(rest, 0);
    if fee_bps > MAX_FEE_BPS {
        return Err(ProgramError::InvalidArgument);
    }

    let mut d = config_pda.try_borrow_mut_data()?;
    if d.len() < CFG_SIZE || d[0..8] != CFG_DISC {
        return Err(ProgramError::InvalidAccountData);
    }
    if &d[8..40] != authority.key().as_slice() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    d[8..40].copy_from_slice(accounts[6].key());
    d[40..72].copy_from_slice(accounts[2].key());
    d[72..104].copy_from_slice(accounts[3].key());
    d[104..136].copy_from_slice(accounts[4].key());
    d[136..168].copy_from_slice(accounts[5].key());
    d[168..170].copy_from_slice(&fee_bps.to_le_bytes());
    Ok(())
}

/// Ix 2: InitPositionVault
/// Accounts: [0: signer_payer (S,W), 1: config_pda, 2: vault_pda (W), 3: system_program]
fn ix_init_position_vault(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    if accounts.len() < 4 || rest.len() < 129 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let payer = &accounts[0];
    let config_pda = &accounts[1];
    let vault_pda = &accounts[2];
    let system_program = &accounts[3];

    if !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !config_pda.is_owned_by(program_id) {
        return Err(ProgramError::IllegalOwner);
    }

    let strategy = rest[0];
    let owner = read_pubkey(rest, 1);
    let position = read_pubkey(rest, 33);
    let lb_pair = read_pubkey(rest, 65);
    let token_mint = read_pubkey(rest, 97);

    {
        let cfg = config_pda.try_borrow_data()?;
        if cfg.len() < CFG_SIZE || cfg[0..8] != CFG_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        if !is_authorized_keeper(&cfg, payer.key()) && payer.key() != &owner {
            return Err(ProgramError::MissingRequiredSignature);
        }
    }

    let (expected_vault, bump) =
        find_program_address(&[b"pos", owner.as_slice(), position.as_slice()], program_id);
    if vault_pda.key() != &expected_vault {
        return Err(ProgramError::InvalidSeeds);
    }
    if vault_pda.lamports() > 0 && vault_pda.data_len() > 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    let bump_slice = [bump];
    let seeds = [
        Seed::from(b"pos"),
        Seed::from(owner.as_slice()),
        Seed::from(position.as_slice()),
        Seed::from(&bump_slice),
    ];
    let signer = [Signer::from(&seeds)];
    create_pda_account(payer, vault_pda, system_program, POS_SIZE, program_id, &signer)?;

    let mut vd = vault_pda.try_borrow_mut_data()?;
    vd[0..8].copy_from_slice(&POS_DISC);
    vd[8..40].copy_from_slice(&owner);
    vd[40..72].copy_from_slice(&position);
    vd[72..104].copy_from_slice(&lb_pair);
    vd[104..136].copy_from_slice(&token_mint);
    vd[136] = strategy;
    vd[137] = bump;
    vd[138] = STATUS_OPEN;
    Ok(())
}

/// Ix 3: MeteoraCpi — Strictly whitelisted Meteora DLMM CPI signed by `vault_pda`.
fn ix_meteora_cpi(program_id: &Pubkey, accounts: &[AccountInfo], meteora_data: &[u8]) -> ProgramResult {
    if accounts.len() < 6 || meteora_data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let caller = &accounts[0];
    let config_pda = &accounts[1];
    let vault_pda = &accounts[2];
    let meteora_prog = &accounts[3];
    let cpi_accs = &accounts[4..];

    if !caller.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if meteora_prog.key() != &METEORA_DLMM_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if !config_pda.is_owned_by(program_id) || !vault_pda.is_owned_by(program_id) {
        return Err(ProgramError::IllegalOwner);
    }
    if cpi_accs.len() > MAX_CPI_ACCOUNTS {
        return Err(ProgramError::InvalidInstructionData);
    }

    let (owner, position, lb_pair, bump) = {
        let vd = vault_pda.try_borrow_data()?;
        if vd.len() < POS_SIZE || vd[0..8] != POS_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        (
            read_pubkey(&vd, 8),
            read_pubkey(&vd, 40),
            read_pubkey(&vd, 72),
            vd[137],
        )
    };

    {
        let cfg = config_pda.try_borrow_data()?;
        if cfg.len() < CFG_SIZE || cfg[0..8] != CFG_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        if !is_authorized_keeper(&cfg, caller.key()) && caller.key() != &owner {
            return Err(ProgramError::MissingRequiredSignature);
        }
    }

    let mut disc = [0u8; 8];
    disc.copy_from_slice(&meteora_data[0..8]);
    let vault_key = vault_pda.key();
    let mut marks_closed = false;

    match disc {
        DISC_INIT_POSITION => {
            if cpi_accs.len() < 4
                || cpi_accs[1].key() != &position
                || cpi_accs[2].key() != &lb_pair
                || cpi_accs[3].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
        }
        DISC_INIT_POSITION_PDA => {
            if cpi_accs.len() < 5
                || cpi_accs[2].key() != &position
                || cpi_accs[3].key() != &lb_pair
                || cpi_accs[4].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
        }
        DISC_ADD_LIQ_V1 => {
            if cpi_accs.len() < 12
                || cpi_accs[0].key() != &position
                || cpi_accs[1].key() != &lb_pair
                || cpi_accs[11].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
        }
        DISC_ADD_LIQ_V2 => {
            if cpi_accs.len() < 10
                || cpi_accs[0].key() != &position
                || cpi_accs[1].key() != &lb_pair
                || cpi_accs[9].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
        }
        DISC_CLAIM_FEE_V1 => {
            if cpi_accs.len() < 9
                || cpi_accs[0].key() != &lb_pair
                || cpi_accs[1].key() != &position
                || cpi_accs[4].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
            assert_token_account_owner(&cpi_accs[7], &owner, vault_key)?;
            assert_token_account_owner(&cpi_accs[8], &owner, vault_key)?;
        }
        DISC_CLAIM_FEE_V2 => {
            if cpi_accs.len() < 7
                || cpi_accs[0].key() != &lb_pair
                || cpi_accs[1].key() != &position
                || cpi_accs[2].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
            assert_token_account_owner(&cpi_accs[5], &owner, vault_key)?;
            assert_token_account_owner(&cpi_accs[6], &owner, vault_key)?;
        }
        DISC_REMOVE_RANGE_V1 | DISC_REMOVE_ALL => {
            if cpi_accs.len() < 12
                || cpi_accs[0].key() != &position
                || cpi_accs[1].key() != &lb_pair
                || cpi_accs[11].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
            assert_token_account_owner(&cpi_accs[3], &owner, vault_key)?;
            assert_token_account_owner(&cpi_accs[4], &owner, vault_key)?;
        }
        DISC_REMOVE_RANGE_V2 => {
            if cpi_accs.len() < 10
                || cpi_accs[0].key() != &position
                || cpi_accs[1].key() != &lb_pair
                || cpi_accs[9].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
            assert_token_account_owner(&cpi_accs[3], &owner, vault_key)?;
            assert_token_account_owner(&cpi_accs[4], &owner, vault_key)?;
        }
        DISC_CLOSE_POS_V1 => {
            if cpi_accs.len() < 6
                || cpi_accs[0].key() != &position
                || cpi_accs[1].key() != &lb_pair
                || cpi_accs[4].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
            let rr = cpi_accs[5].key();
            if rr != &owner && rr != vault_key {
                return Err(ProgramError::IllegalOwner);
            }
            marks_closed = true;
        }
        DISC_CLOSE_POS_V2 | DISC_CLOSE_IF_EMPTY => {
            if cpi_accs.len() < 3
                || cpi_accs[0].key() != &position
                || cpi_accs[1].key() != vault_key
            {
                return Err(ProgramError::InvalidAccountData);
            }
            let rr = cpi_accs[2].key();
            if rr != &owner && rr != vault_key {
                return Err(ProgramError::IllegalOwner);
            }
            marks_closed = true;
        }
        _ => return Err(ProgramError::InvalidInstructionData),
    }

    let n = cpi_accs.len();
    let metas: [AccountMeta; MAX_CPI_ACCOUNTS] = core::array::from_fn(|i| {
        if i < n {
            let a = &cpi_accs[i];
            AccountMeta {
                pubkey: a.key(),
                is_writable: a.is_writable(),
                is_signer: a.is_signer() || a.key() == vault_key,
            }
        } else {
            AccountMeta::readonly(vault_key)
        }
    });
    let info_refs: [&AccountInfo; MAX_CPI_ACCOUNTS] = core::array::from_fn(|i| {
        if i < n {
            &cpi_accs[i]
        } else {
            vault_pda
        }
    });

    let ix = Instruction {
        program_id: &METEORA_DLMM_PROGRAM_ID,
        accounts: &metas[..n],
        data: meteora_data,
    };

    let bump_slice = [bump];
    let seeds = [
        Seed::from(b"pos"),
        Seed::from(owner.as_slice()),
        Seed::from(position.as_slice()),
        Seed::from(&bump_slice),
    ];
    let signer = [Signer::from(&seeds)];
    slice_invoke_signed(&ix, &info_refs[..n], &signer)?;

    if marks_closed {
        let mut vd = vault_pda.try_borrow_mut_data()?;
        vd[138] = STATUS_CLOSED;
    }

    Ok(())
}

/// Ix 4: SettleSolToOwner
fn ix_settle_sol_to_owner(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    if accounts.len() < 5 || rest.is_empty() {
        return Err(ProgramError::InvalidInstructionData);
    }
    let caller = &accounts[0];
    let config_pda = &accounts[1];
    let vault_pda = &accounts[2];
    let owner_dest = &accounts[3];
    let treasury_dest = &accounts[4];
    let close_vault = rest[0] == 1;

    if !caller.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !config_pda.is_owned_by(program_id) || !vault_pda.is_owned_by(program_id) {
        return Err(ProgramError::IllegalOwner);
    }

    let (owner, status) = {
        let vd = vault_pda.try_borrow_data()?;
        if vd.len() < POS_SIZE || vd[0..8] != POS_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        (read_pubkey(&vd, 8), vd[138])
    };

    let is_owner = caller.key() == &owner;
    let (treasury, fee_bps) = {
        let cfg = config_pda.try_borrow_data()?;
        if cfg.len() < CFG_SIZE || cfg[0..8] != CFG_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        if !is_owner && !is_authorized_keeper(&cfg, caller.key()) {
            return Err(ProgramError::MissingRequiredSignature);
        }
        (read_pubkey(&cfg, 136), read_u16(&cfg, 168))
    };

    if owner_dest.key() != &owner || treasury_dest.key() != &treasury {
        return Err(ProgramError::IllegalOwner);
    }

    let total_lamports = vault_pda.lamports();
    let min_rent = Rent::get()?.minimum_balance(POS_SIZE);
    let can_close = close_vault && status == STATUS_CLOSED;

    let distributable = if can_close {
        total_lamports
    } else {
        total_lamports.saturating_sub(min_rent)
    };
    if distributable == 0 {
        return Ok(());
    }

    let fee_basis = if can_close {
        distributable.saturating_sub(min_rent)
    } else {
        distributable
    };
    let fee_lamports = if is_owner || fee_bps == 0 {
        0u64
    } else {
        ((fee_basis as u128 * fee_bps.min(MAX_FEE_BPS) as u128) / 10_000u128) as u64
    };
    let owner_lamports = distributable.saturating_sub(fee_lamports);

    *vault_pda.try_borrow_mut_lamports()? = total_lamports.saturating_sub(distributable);
    *owner_dest.try_borrow_mut_lamports()? = owner_dest
        .lamports()
        .checked_add(owner_lamports)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    if fee_lamports > 0 {
        *treasury_dest.try_borrow_mut_lamports()? = treasury_dest
            .lamports()
            .checked_add(fee_lamports)
            .ok_or(ProgramError::ArithmeticOverflow)?;
    }

    if can_close {
        let mut vd = vault_pda.try_borrow_mut_data()?;
        vd.fill(0);
    }

    Ok(())
}

/// Ix 5: SweepTokenToOwner — Transfers SPL/Token-2022 tokens strictly from `vault_ata` to `owner_ata`.
fn ix_sweep_token_to_owner(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    if accounts.len() < 7 || rest.len() < 9 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let caller = &accounts[0];
    let config_pda = &accounts[1];
    let vault_pda = &accounts[2];
    let vault_ata = &accounts[3];
    let owner_ata = &accounts[4];
    let token_mint = &accounts[5];
    let token_program = &accounts[6];

    if !caller.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !config_pda.is_owned_by(program_id) || !vault_pda.is_owned_by(program_id) {
        return Err(ProgramError::IllegalOwner);
    }
    if !is_token_program(token_program.key()) {
        return Err(ProgramError::IncorrectProgramId);
    }

    let (owner, position, bump) = {
        let vd = vault_pda.try_borrow_data()?;
        if vd.len() < POS_SIZE || vd[0..8] != POS_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        (read_pubkey(&vd, 8), read_pubkey(&vd, 40), vd[137])
    };
    {
        let cfg = config_pda.try_borrow_data()?;
        if cfg.len() < CFG_SIZE || cfg[0..8] != CFG_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        if !is_authorized_keeper(&cfg, caller.key()) && caller.key() != &owner {
            return Err(ProgramError::MissingRequiredSignature);
        }
    }

    assert_token_account_owner(vault_ata, vault_pda.key(), vault_pda.key())?;
    assert_token_account_owner(owner_ata, &owner, &owner)?;

    let mut amount = read_u64(rest, 0);
    let decimals = rest[8];
    if amount == 0 {
        let ata_data = vault_ata.try_borrow_data()?;
        amount = read_u64(&ata_data, 64);
    }
    if amount == 0 {
        return Ok(());
    }

    let mut ix_data = [0u8; 10];
    ix_data[0] = 12; // TransferChecked
    ix_data[1..9].copy_from_slice(&amount.to_le_bytes());
    ix_data[9] = decimals;

    let metas = [
        AccountMeta::writable(vault_ata.key()),
        AccountMeta::readonly(token_mint.key()),
        AccountMeta::writable(owner_ata.key()),
        AccountMeta::readonly_signer(vault_pda.key()),
    ];
    let ix = Instruction {
        program_id: token_program.key(),
        accounts: &metas,
        data: &ix_data,
    };
    let bump_slice = [bump];
    let seeds = [
        Seed::from(b"pos"),
        Seed::from(owner.as_slice()),
        Seed::from(position.as_slice()),
        Seed::from(&bump_slice),
    ];
    let signer = [Signer::from(&seeds)];
    slice_invoke_signed(&ix, &[vault_ata, token_mint, owner_ata, vault_pda], &signer)
}

/// Ix 6: CloseVaultTokenAccount — Closes a vault-owned WSOL or empty token account,
/// strictly sending unwrapped lamports/rent ONLY to `vault_pda` or `vault.owner`.
/// Accounts: [0: caller (S), 1: config_pda, 2: vault_pda (W), 3: vault_ata (W), 4: lamport_dest (W), 5: token_program]
fn ix_close_vault_token_account(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    if accounts.len() < 6 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let caller = &accounts[0];
    let config_pda = &accounts[1];
    let vault_pda = &accounts[2];
    let vault_ata = &accounts[3];
    let lamport_dest = &accounts[4];
    let token_program = &accounts[5];

    if !caller.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !config_pda.is_owned_by(program_id) || !vault_pda.is_owned_by(program_id) {
        return Err(ProgramError::IllegalOwner);
    }
    if !is_token_program(token_program.key()) {
        return Err(ProgramError::IncorrectProgramId);
    }

    let (owner, position, bump) = {
        let vd = vault_pda.try_borrow_data()?;
        if vd.len() < POS_SIZE || vd[0..8] != POS_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        (read_pubkey(&vd, 8), read_pubkey(&vd, 40), vd[137])
    };
    {
        let cfg = config_pda.try_borrow_data()?;
        if cfg.len() < CFG_SIZE || cfg[0..8] != CFG_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        if !is_authorized_keeper(&cfg, caller.key()) && caller.key() != &owner {
            return Err(ProgramError::MissingRequiredSignature);
        }
    }

    assert_token_account_owner(vault_ata, vault_pda.key(), vault_pda.key())?;
    if lamport_dest.key() != vault_pda.key() && lamport_dest.key() != &owner {
        return Err(ProgramError::IllegalOwner);
    }

    // SPL Token / Token-2022 CloseAccount (tag = 9)
    let ix_data = [9u8];
    let metas = [
        AccountMeta::writable(vault_ata.key()),
        AccountMeta::writable(lamport_dest.key()),
        AccountMeta::readonly_signer(vault_pda.key()),
    ];
    let ix = Instruction {
        program_id: token_program.key(),
        accounts: &metas,
        data: &ix_data,
    };
    let bump_slice = [bump];
    let seeds = [
        Seed::from(b"pos"),
        Seed::from(owner.as_slice()),
        Seed::from(position.as_slice()),
        Seed::from(&bump_slice),
    ];
    let signer = [Signer::from(&seeds)];
    slice_invoke_signed(&ix, &[vault_ata, lamport_dest, vault_pda], &signer)
}
