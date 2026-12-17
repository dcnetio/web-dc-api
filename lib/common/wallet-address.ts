import type { Account } from "./types/types";

// Accept a missing prefix, but never pad or truncate a storage public key.
export function walletAddress(value: unknown): string {
  if (typeof value !== "string") return "";
  const hex = value.trim().replace(/^0x/i, "");
  return /^[0-9a-f]{40}$/i.test(hex) && !/^0+$/.test(hex) ? "0x" + hex : "";
}

export function loginWalletAddress(login: Account): string {
  const address = walletAddress(login.ethAccount);
  const info = login.accountInfo;
  // Only use metadata delivered with this login. The browser's selected
  // wallet and the previous DC session may belong to different accounts.
  if (!login.nftAccount || info?.nftAccount !== login.nftAccount) return address;
  const fallback = walletAddress(info.account);
  if (address && fallback && address.toLowerCase() !== fallback.toLowerCase()) return "";
  return address || fallback;
}
