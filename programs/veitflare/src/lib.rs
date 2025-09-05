use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{self, Mint, Token, TokenAccount, Transfer},
};

// Replace this with your actual program ID after running `anchor keys list`
declare_id!("3BKcKKW11oHmooqqodS4FzVQRBD8RTLdGuxJnLA58L39");

#[program]
pub mod veitflare {
    use super::*;

    pub fn initialize_lock_sol(
        ctx: Context<InitializeLockSol>,
        amount: u64,
        unlock_timestamp: i64,
        bump: u8,
    ) -> Result<()> {
        let time_locked_wallet = &mut ctx.accounts.time_locked_wallet;
        let clock = Clock::get()?;

        // Validate unlock timestamp is in the future
        require!(
            unlock_timestamp > clock.unix_timestamp,
            VeitFlareError::InvalidUnlockTime
        );

        // Validate amount is greater than 0
        require!(amount > 0, VeitFlareError::InvalidAmount);

        // Initialize wallet state first
        time_locked_wallet.amount = amount;
        time_locked_wallet.unlock_timestamp = unlock_timestamp;
        time_locked_wallet.owner = ctx.accounts.owner.key();
        time_locked_wallet.recipient = ctx.accounts.recipient.key();
        time_locked_wallet.token_type = TokenType::Sol as u8;
        time_locked_wallet.mint = None;
        time_locked_wallet.bump = bump;

        // Transfer SOL from owner to PDA
        let cpi_context = CpiContext::new(
            ctx.accounts.system_program.to_account_info(),
            anchor_lang::system_program::Transfer {
                from: ctx.accounts.owner.to_account_info(),
                to: ctx.accounts.time_locked_wallet.to_account_info(),
            },
        );
        anchor_lang::system_program::transfer(cpi_context, amount)?;

        emit!(WalletCreated {
            wallet: ctx.accounts.time_locked_wallet.key(),
            owner: ctx.accounts.owner.key(),
            recipient: ctx.accounts.recipient.key(),
            amount,
            unlock_timestamp,
            token_type: TokenType::Sol as u8,
        });

        Ok(())
    }

    pub fn initialize_lock_spl(
        ctx: Context<InitializeLockSpl>,
        amount: u64,
        unlock_timestamp: i64,
        token_type: u8,
        bump: u8,
    ) -> Result<()> {
        let time_locked_wallet = &mut ctx.accounts.time_locked_wallet;
        let clock = Clock::get()?;

        // Validate unlock timestamp is in the future
        require!(
            unlock_timestamp > clock.unix_timestamp,
            VeitFlareError::InvalidUnlockTime
        );

        // Validate amount is greater than 0
        require!(amount > 0, VeitFlareError::InvalidAmount);

        // Validate token type
        require!(
            token_type > 0 && token_type <= 6,
            VeitFlareError::InvalidTokenType
        );

        // Transfer SPL tokens from owner to PDA
        let cpi_accounts = Transfer {
            from: ctx.accounts.owner_token_account.to_account_info(),
            to: ctx.accounts.pda_token_account.to_account_info(),
            authority: ctx.accounts.owner.to_account_info(),
        };
        let cpi_program = ctx.accounts.token_program.to_account_info();
        let cpi_ctx = CpiContext::new(cpi_program, cpi_accounts);
        token::transfer(cpi_ctx, amount)?;

        // Initialize wallet state
        time_locked_wallet.amount = amount;
        time_locked_wallet.unlock_timestamp = unlock_timestamp;
        time_locked_wallet.owner = ctx.accounts.owner.key();
        time_locked_wallet.recipient = ctx.accounts.recipient.key();
        time_locked_wallet.token_type = token_type;
        time_locked_wallet.mint = Some(ctx.accounts.mint.key());
        time_locked_wallet.bump = bump;

        emit!(WalletCreated {
            wallet: ctx.accounts.time_locked_wallet.key(),
            owner: ctx.accounts.owner.key(),
            recipient: ctx.accounts.recipient.key(),
            amount,
            unlock_timestamp,
            token_type,
        });

        Ok(())
    }

    pub fn withdraw_sol(ctx: Context<WithdrawSol>) -> Result<()> {
        let time_locked_wallet = &ctx.accounts.time_locked_wallet;
        let clock = Clock::get()?;

        // Validate unlock time has passed
        require!(
            clock.unix_timestamp >= time_locked_wallet.unlock_timestamp,
            VeitFlareError::WalletStillLocked
        );

        // Validate signer is the recipient
        require!(
            ctx.accounts.recipient.key() == time_locked_wallet.recipient,
            VeitFlareError::UnauthorizedWithdrawal
        );

        // Validate token type is SOL
        require!(
            time_locked_wallet.token_type == TokenType::Sol as u8,
            VeitFlareError::InvalidTokenType
        );

        let amount = time_locked_wallet.amount;

        // The SOL transfer is handled automatically by the `close = recipient` constraint
        // on the `time_locked_wallet` account. When this instruction completes, the
        // account will be closed and its lamports transferred to the recipient.

        emit!(FundsWithdrawn {
            wallet: ctx.accounts.time_locked_wallet.key(),
            recipient: ctx.accounts.recipient.key(),
            amount,
            token_type: TokenType::Sol as u8,
        });

        Ok(())
    }

    pub fn withdraw_spl(ctx: Context<WithdrawSpl>) -> Result<()> {
        let time_locked_wallet = &ctx.accounts.time_locked_wallet;
        let clock = Clock::get()?;

        // Validate unlock time has passed
        require!(
            clock.unix_timestamp >= time_locked_wallet.unlock_timestamp,
            VeitFlareError::WalletStillLocked
        );

        // Validate signer is the recipient
        require!(
            ctx.accounts.recipient.key() == time_locked_wallet.recipient,
            VeitFlareError::UnauthorizedWithdrawal
        );

        // Validate token type is not SOL
        require!(
            time_locked_wallet.token_type != TokenType::Sol as u8,
            VeitFlareError::InvalidTokenType
        );

        let amount = time_locked_wallet.amount;
        let bump = time_locked_wallet.bump;

        // Transfer SPL tokens from PDA to recipient
        let seeds = &[
            b"time_locked_wallet",
            time_locked_wallet.owner.as_ref(),
            &[bump],
        ];
        let signer = &[&seeds[..]];

        let cpi_accounts = Transfer {
            from: ctx.accounts.pda_token_account.to_account_info(),
            to: ctx.accounts.recipient_token_account.to_account_info(),
            authority: ctx.accounts.time_locked_wallet.to_account_info(),
        };
        let cpi_program = ctx.accounts.token_program.to_account_info();
        let cpi_ctx = CpiContext::new_with_signer(cpi_program, cpi_accounts, signer);
        token::transfer(cpi_ctx, amount)?;

        emit!(FundsWithdrawn {
            wallet: ctx.accounts.time_locked_wallet.key(),
            recipient: ctx.accounts.recipient.key(),
            amount,
            token_type: time_locked_wallet.token_type,
        });

        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(amount: u64, unlock_timestamp: i64, bump: u8)]
pub struct InitializeLockSol<'info> {
    #[account(
        init,
        payer = owner,
        space = TimeLockedWallet::LEN,
        seeds = [b"time_locked_wallet", owner.key().as_ref()],
        bump
    )]
    pub time_locked_wallet: Account<'info, TimeLockedWallet>,
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: This is the recipient who can withdraw funds
    pub recipient: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(amount: u64, unlock_timestamp: i64, token_type: u8, bump: u8)]
pub struct InitializeLockSpl<'info> {
    #[account(
        init,
        payer = owner,
        space = TimeLockedWallet::LEN,
        seeds = [b"time_locked_wallet", owner.key().as_ref()],
        bump
    )]
    pub time_locked_wallet: Account<'info, TimeLockedWallet>,
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: This is the recipient who can withdraw funds
    pub recipient: UncheckedAccount<'info>,
    pub mint: Account<'info, Mint>,
    #[account(mut)]
    pub owner_token_account: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = owner,
        associated_token::mint = mint,
        associated_token::authority = time_locked_wallet,
    )]
    pub pda_token_account: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawSol<'info> {
    #[account(
        mut,
        seeds = [b"time_locked_wallet", time_locked_wallet.owner.as_ref()],
        bump = time_locked_wallet.bump,
        close = recipient
    )]
    pub time_locked_wallet: Account<'info, TimeLockedWallet>,
    #[account(mut)]
    pub recipient: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawSpl<'info> {
    #[account(
        mut,
        seeds = [b"time_locked_wallet", time_locked_wallet.owner.as_ref()],
        bump = time_locked_wallet.bump,
        close = recipient
    )]
    pub time_locked_wallet: Account<'info, TimeLockedWallet>,
    #[account(mut)]
    pub recipient: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = time_locked_wallet,
    )]
    pub pda_token_account: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = recipient,
        associated_token::mint = mint,
        associated_token::authority = recipient,
    )]
    pub recipient_token_account: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[account]
pub struct TimeLockedWallet {
    pub amount: u64,
    pub unlock_timestamp: i64,
    pub owner: Pubkey,
    pub recipient: Pubkey,
    pub token_type: u8,
    pub mint: Option<Pubkey>,
    pub bump: u8,
}

impl TimeLockedWallet {
    pub const LEN: usize = 8 + // discriminator
        8 + // amount
        8 + // unlock_timestamp
        32 + // owner
        32 + // recipient
        1 + // token_type
        (1 + 32) + // mint (Option<Pubkey>)
        1; // bump
}

#[repr(u8)]
pub enum TokenType {
    Sol = 0,
    Usdc = 1,
    Bonk = 2,
    Usdt = 3,
    Jup = 4,
    Ray = 5,
    Usdg = 6,
}

#[error_code]
pub enum VeitFlareError {
    #[msg("Unlock timestamp must be in the future")]
    InvalidUnlockTime,
    #[msg("Amount must be greater than 0")]
    InvalidAmount,
    #[msg("Wallet is still locked")]
    WalletStillLocked,
    #[msg("Only the recipient can withdraw funds")]
    UnauthorizedWithdrawal,
    #[msg("Invalid token type")]
    InvalidTokenType,
}

#[event]
pub struct WalletCreated {
    pub wallet: Pubkey,
    pub owner: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub unlock_timestamp: i64,
    pub token_type: u8,
}

#[event]
pub struct FundsWithdrawn {
    pub wallet: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub token_type: u8,
}
