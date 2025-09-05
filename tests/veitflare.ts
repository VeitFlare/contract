import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Veitflare } from "../target/types/veitflare";
import { 
  PublicKey, 
  Keypair, 
  SystemProgram,
  LAMPORTS_PER_SOL 
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createMint,
  createAssociatedTokenAccount,
  mintTo,
  getAssociatedTokenAddress,
} from "@solana/spl-token";
import { expect } from "chai";

describe("veitflare", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.Veitflare as Program<Veitflare>;
  
  let owner: Keypair;
  let recipient: Keypair;
  let mint: PublicKey;
  let ownerTokenAccount: PublicKey;
  let recipientTokenAccount: PublicKey;
  
  before(async () => {
    owner = Keypair.generate();
    recipient = Keypair.generate();
    
    // Airdrop SOL to accounts
    const ownerAirdropSignature = await provider.connection.requestAirdrop(owner.publicKey, 2 * LAMPORTS_PER_SOL);
    const latestBlockhashOwner = await provider.connection.getLatestBlockhash();
    await provider.connection.confirmTransaction({
      blockhash: latestBlockhashOwner.blockhash,
      lastValidBlockHeight: latestBlockhashOwner.lastValidBlockHeight,
      signature: ownerAirdropSignature,
    });

    const recipientAirdropSignature = await provider.connection.requestAirdrop(recipient.publicKey, 2 * LAMPORTS_PER_SOL);
    const latestBlockhashRecipient = await provider.connection.getLatestBlockhash();
    await provider.connection.confirmTransaction({
      blockhash: latestBlockhashRecipient.blockhash,
      lastValidBlockHeight: latestBlockhashRecipient.lastValidBlockHeight,
      signature: recipientAirdropSignature,
    });
    
    // Create mint and token accounts for SPL token testing
    mint = await createMint(
      provider.connection,
      provider.wallet.payer, // Use provider's wallet as payer
      owner.publicKey,
      null,
      6
    );
    
    ownerTokenAccount = await createAssociatedTokenAccount(
      provider.connection,
      provider.wallet.payer, // Use provider's wallet as payer
      mint,
      owner.publicKey
    );
    
    // Mint tokens to owner
    await mintTo(
      provider.connection,
      provider.wallet.payer, // Use provider's wallet as payer
      mint,
      ownerTokenAccount,
      owner, // Mint authority
      1000000 // 1 token with 6 decimals
    );
  });

  describe("SOL Time-Locked Wallet", () => {
    let timeLockedWalletPda: PublicKey;
    let bump: number;
    
    it("Creates a SOL time-locked wallet", async () => {
      const unlockTimestamp = new anchor.BN(Date.now() / 1000 + 3); // 3 seconds from now
      const amount = new anchor.BN(0.5 * LAMPORTS_PER_SOL);
      
      [timeLockedWalletPda, bump] = PublicKey.findProgramAddressSync(
        [Buffer.from("time_locked_wallet"), owner.publicKey.toBuffer()],
        program.programId
      );
      
      await program.methods
        .initializeLockSol(amount, unlockTimestamp, bump)
        .accounts({
          timeLockedWallet: timeLockedWalletPda,
          owner: owner.publicKey,
          recipient: recipient.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([owner])
        .rpc();
        
      const walletAccount = await program.account.timeLockedWallet.fetch(timeLockedWalletPda);
      
      expect(walletAccount.amount.toNumber()).to.equal(amount.toNumber());
      expect(walletAccount.owner.toString()).to.equal(owner.publicKey.toString());
      expect(walletAccount.recipient.toString()).to.equal(recipient.publicKey.toString());
      expect(walletAccount.tokenType).to.equal(0); // SOL
    });
    
    it("Fails to withdraw before unlock time", async () => {
      try {
        await program.methods
          .withdrawSol()
          .accounts({
            timeLockedWallet: timeLockedWalletPda,
            recipient: recipient.publicKey,
            systemProgram: SystemProgram.programId,
          })
          .signers([recipient])
          .rpc();
        expect.fail("Should have failed");
      } catch (error) {
        expect(error.toString()).to.include("Wallet is still locked");
      }
    });
    
    it("Fails unauthorized withdrawal", async () => {
      // Wait for the lock time to pass
      await new Promise(resolve => setTimeout(resolve, 4000));

      const unauthorizedUser = Keypair.generate();
      const airdropSignature = await provider.connection.requestAirdrop(unauthorizedUser.publicKey, LAMPORTS_PER_SOL);
      const latestBlockhash = await provider.connection.getLatestBlockhash();
      await provider.connection.confirmTransaction({
        blockhash: latestBlockhash.blockhash,
        lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
        signature: airdropSignature,
      });
      
      try {
        await program.methods
          .withdrawSol()
          .accounts({
            timeLockedWallet: timeLockedWalletPda,
            recipient: unauthorizedUser.publicKey,
            systemProgram: SystemProgram.programId,
          })
          .signers([unauthorizedUser])
          .rpc();
        expect.fail("Should have failed");
      } catch (error) {
        expect(error.toString()).to.include("Unauthorized");
      }
    });

    it("Successfully withdraws SOL after unlock time", async () => {
      // Wait for the lock time to pass
      await new Promise(resolve => setTimeout(resolve, 4000));

      const recipientBalanceBefore = await provider.connection.getBalance(recipient.publicKey);

      await program.methods
        .withdrawSol()
        .accounts({
          timeLockedWallet: timeLockedWalletPda,
          recipient: recipient.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([recipient])
        .rpc();

      const recipientBalanceAfter = await provider.connection.getBalance(recipient.publicKey);
      
      // Check if recipient's balance increased
      expect(recipientBalanceAfter).to.be.greaterThan(recipientBalanceBefore);

      // Check if the wallet account is closed
      const walletAccountInfo = await provider.connection.getAccountInfo(timeLockedWalletPda);
      expect(walletAccountInfo).to.be.null;
    });
  });

  describe("SPL Token Time-Locked Wallet", () => {
    let timeLockedWalletPda: PublicKey;
    let pdaTokenAccount: PublicKey;
    let bump: number;
    let newOwner: Keypair;
    let newRecipient: Keypair;
    let newOwnerTokenAccount: PublicKey;
    
    before(async () => {
      newOwner = Keypair.generate();
      newRecipient = Keypair.generate();
      
      // Airdrop SOL
      const newOwnerAirdropSignature = await provider.connection.requestAirdrop(newOwner.publicKey, 2 * LAMPORTS_PER_SOL);
      const latestBlockhashNewOwner = await provider.connection.getLatestBlockhash();
      await provider.connection.confirmTransaction({
        blockhash: latestBlockhashNewOwner.blockhash,
        lastValidBlockHeight: latestBlockhashNewOwner.lastValidBlockHeight,
        signature: newOwnerAirdropSignature,
      });

      const newRecipientAirdropSignature = await provider.connection.requestAirdrop(newRecipient.publicKey, 2 * LAMPORTS_PER_SOL);
      const latestBlockhashNewRecipient = await provider.connection.getLatestBlockhash();
      await provider.connection.confirmTransaction({
        blockhash: latestBlockhashNewRecipient.blockhash,
        lastValidBlockHeight: latestBlockhashNewRecipient.lastValidBlockHeight,
        signature: newRecipientAirdropSignature,
      });
      
      // Create token account for new owner
      newOwnerTokenAccount = await createAssociatedTokenAccount(
        provider.connection,
        provider.wallet.payer, // Use provider's wallet as payer
        mint,
        newOwner.publicKey
      );
      
      // Mint tokens to new owner
      await mintTo(
        provider.connection,
        provider.wallet.payer, // Use provider's wallet as payer
        mint,
        newOwnerTokenAccount,
        owner, // Mint authority
        500000 // 0.5 tokens with 6 decimals
      );
    });
    
    it("Creates an SPL token time-locked wallet", async () => {
      [timeLockedWalletPda, bump] = PublicKey.findProgramAddressSync(
        [Buffer.from("time_locked_wallet"), newOwner.publicKey.toBuffer()],
        program.programId
      );
      
      pdaTokenAccount = await getAssociatedTokenAddress(
        mint,
        timeLockedWalletPda,
        true
      );
      
      const unlockTimestamp = new anchor.BN(Date.now() / 1000 + 3); // 3 seconds from now
      const amount = new anchor.BN(500000);
      const tokenType = 1; // USDC
      
      await program.methods
        .initializeLockSpl(amount, unlockTimestamp, tokenType, bump)
        .accounts({
          timeLockedWallet: timeLockedWalletPda,
          owner: newOwner.publicKey,
          recipient: newRecipient.publicKey,
          mint: mint,
          ownerTokenAccount: newOwnerTokenAccount,
          pdaTokenAccount: pdaTokenAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([newOwner])
        .rpc();
        
      const walletAccount = await program.account.timeLockedWallet.fetch(timeLockedWalletPda);
      
      expect(walletAccount.amount.toNumber()).to.equal(amount.toNumber());
      expect(walletAccount.owner.toString()).to.equal(newOwner.publicKey.toString());
      expect(walletAccount.recipient.toString()).to.equal(newRecipient.publicKey.toString());
      expect(walletAccount.tokenType).to.equal(tokenType);
    });
    
    it("Fails to withdraw SPL tokens before unlock time", async () => {
      const recipientTokenAccount = await getAssociatedTokenAddress(
        mint,
        newRecipient.publicKey,
        false
      );
      
      try {
        await program.methods
          .withdrawSpl()
          .accounts({
            timeLockedWallet: timeLockedWalletPda,
            recipient: newRecipient.publicKey,
            mint: mint,
            pdaTokenAccount: pdaTokenAccount,
            recipientTokenAccount: recipientTokenAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([newRecipient])
          .rpc();
        expect.fail("Should have failed");
      } catch (error) {
        expect(error.toString()).to.include("Wallet is still locked");
      }
    });

    it("Successfully withdraws SPL tokens after unlock time", async () => {
      // Wait for the lock time to pass
      await new Promise(resolve => setTimeout(resolve, 4000));

      const recipientTokenAccount = await createAssociatedTokenAccount(
        provider.connection,
        newRecipient,
        mint,
        newRecipient.publicKey
      );

      await program.methods
        .withdrawSpl()
        .accounts({
          timeLockedWallet: timeLockedWalletPda,
          recipient: newRecipient.publicKey,
          mint: mint,
          pdaTokenAccount: pdaTokenAccount,
          recipientTokenAccount: recipientTokenAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([newRecipient])
        .rpc();

      const tokenAccountInfo = await provider.connection.getTokenAccountBalance(recipientTokenAccount);
      expect(tokenAccountInfo.value.uiAmount).to.equal(0.5);
    });
  });

  describe("Error Cases", () => {
    it("Fails to create wallet with past unlock timestamp", async () => {
      const pastTimestamp = new anchor.BN(Date.now() / 1000 - 3600); // 1 hour ago
      const amount = new anchor.BN(0.1 * LAMPORTS_PER_SOL);
      
      const newOwner = Keypair.generate();
      const airdropSignature = await provider.connection.requestAirdrop(newOwner.publicKey, 2 * LAMPORTS_PER_SOL);
      const latestBlockhash = await provider.connection.getLatestBlockhash();
      await provider.connection.confirmTransaction({
        blockhash: latestBlockhash.blockhash,
        lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
        signature: airdropSignature,
      });
      
      const [pda, bump] = PublicKey.findProgramAddressSync(
        [Buffer.from("time_locked_wallet"), newOwner.publicKey.toBuffer()],
        program.programId
      );
      
      try {
        await program.methods
          .initializeLockSol(amount, pastTimestamp, bump)
          .accounts({
            timeLockedWallet: pda,
            owner: newOwner.publicKey,
            recipient: recipient.publicKey,
            systemProgram: SystemProgram.programId,
          })
          .signers([newOwner])
          .rpc();
        expect.fail("Should have failed");
      } catch (error) {
        expect(error.toString()).to.include("InvalidUnlockTime");
      }
    });
    
    it("Fails to create wallet with zero amount", async () => {
      const futureTimestamp = new anchor.BN(Date.now() / 1000 + 3600);
      const amount = new anchor.BN(0);
      
      const newOwner = Keypair.generate();
      const airdropSignature = await provider.connection.requestAirdrop(newOwner.publicKey, 2 * LAMPORTS_PER_SOL);
      const latestBlockhash = await provider.connection.getLatestBlockhash();
      await provider.connection.confirmTransaction({
        blockhash: latestBlockhash.blockhash,
        lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
        signature: airdropSignature,
      });
      
      const [pda, bump] = PublicKey.findProgramAddressSync(
        [Buffer.from("time_locked_wallet"), newOwner.publicKey.toBuffer()],
        program.programId
      );
      
      try {
        await program.methods
          .initializeLockSol(amount, futureTimestamp, bump)
          .accounts({
            timeLockedWallet: pda,
            owner: newOwner.publicKey,
            recipient: recipient.publicKey,
            systemProgram: SystemProgram.programId,
          })
          .signers([newOwner])
          .rpc();
        expect.fail("Should have failed");
      } catch (error) {
        expect(error.toString()).to.include("InvalidAmount");
      }
    });
  });
});
