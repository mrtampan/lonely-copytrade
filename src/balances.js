import { PublicKey } from '@solana/web3.js';
import { config } from './config.js';
import { tokenMeta, tokenLabel } from './price.js';

const TOKEN_PROGRAMS = [
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
];

export async function fetchWalletBalances(conn, wallet) {
  const owner = new PublicKey(wallet.address);
  const [lamports, accountResults] = await Promise.all([
    conn.getBalance(owner, 'confirmed'),
    Promise.all(TOKEN_PROGRAMS.map(programId => conn.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(programId) }, 'confirmed'))),
  ]);
  const tokens = [];
  for (const result of accountResults) {
    for (const { account } of result.value) {
      const info = account.data.parsed.info;
      const amount = Number(info.tokenAmount.uiAmountString || 0);
      if (!amount) continue;
      const mint = info.mint;
      const meta = await tokenMeta(mint);
      tokens.push({ mint, amount, label: tokenLabel(meta, mint) });
    }
  }
  tokens.sort((a, b) => b.amount - a.amount);
  return { wallet, sol: lamports / 1e9, tokens };
}
