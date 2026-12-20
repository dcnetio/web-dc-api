import type { Account, AccountInfo } from "./types/types";

// Accept a missing prefix, but never pad or truncate a storage public key.
export function walletAddress(value: unknown): string {
  if (typeof value !== "string") return "";
  const hex = value.trim().replace(/^0x/i, "");
  return /^[0-9a-f]{40}$/i.test(hex) && !/^0+$/.test(hex) ? "0x" + hex : "";
}

export function loginWalletAddress(login: Account): string {
  const address = walletAddress(login.ethAccount);
  // 应用登录的 accountInfo.account 是应用公钥，EVM 地址只取顶层 ethAccount。
  if ((login.loginMethod === "phone" || login.loginMethod === "wechat") && !address) return "";
  const info = login.accountInfo;
  // Only use metadata delivered with this login. The browser's selected
  // wallet and the previous DC session may belong to different accounts.
  if (!login.nftAccount || info?.nftAccount !== login.nftAccount) return address;
  const fallback = walletAddress(info.account);
  if (address && fallback && address.toLowerCase() !== fallback.toLowerCase()) return "";
  return address || fallback;
}

// 微信和手机号登录的 account 是 32 字节应用公钥，不能用于 EVM 签名。
// 静默恢复时钱包可能只返回顶层账号和公钥，不能复用上一次的资料。
export function loginAccountInfo(login: Account, evmAddress: string): AccountInfo | undefined {
  const info = login.accountInfo;
  const appAddress = login.appAccount?.length === 32
    ? "0x" + Array.from(login.appAccount, byte => byte.toString(16).padStart(2, "0")).join("")
    : "";
  const appLogin = login.loginMethod === "phone" || login.loginMethod === "wechat";
  const address = appLogin ? appAddress : evmAddress || (!login.ethAccount ? appAddress : "");
  if (info?.nftAccount && (!login.nftAccount || login.nftAccount === info.nftAccount)) {
    if (!info.account) return info;
    // 过渡版本可能同时返回应用资料和 ethAccount，但没有登录方式。
    // 仅保留与本次公钥相符的资料，不据此推断登录方式。
    const matchesApp = appAddress && typeof info.account === "string" && info.account.toLowerCase() === appAddress;
    if (matchesApp && (!login.loginMethod || appLogin || !evmAddress)) return info;
    if (!appLogin && evmAddress && walletAddress(info.account).toLowerCase() === evmAddress.toLowerCase()) return info;
  }
  if (!login.nftAccount) return undefined;
  return { nftAccount: login.nftAccount, name: login.nftAccount, account: address } as AccountInfo;
}
