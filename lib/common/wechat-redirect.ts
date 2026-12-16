import type { WalletLoginOptions } from "./types/types";

export const WECHAT_RETURN_PARAMS = ["dc_wechat_state", "dc_wechat_code", "dc_wechat_error", "dc_wechat_ticket"] as const;
export const WECHAT_REDIRECT_TTL = 300000;

export function httpUrl(raw: string): URL {
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("Invalid WeChat redirect URL");
  }
  return url;
}

// All wallet versions share the root relay. Versioned callbacks remain valid during rollout.
export function parseWechatRedirect(raw: string, state: string, walletPage: URL) {
  const auth = httpUrl(raw);
  const redirect = httpUrl(auth.searchParams.get("redirect_uri") || "");
  const walletBase = walletPage.pathname.replace(/\/(login|redirect)$/, "");
  if (!/^[a-f0-9]{64}$/.test(state) ||
      auth.origin !== "https://open.weixin.qq.com" ||
      auth.pathname !== "/connect/oauth2/authorize" ||
      auth.searchParams.get("state") !== state ||
      ["scope", "state", "redirect_uri", "response_type", "appid"].some(key => auth.searchParams.getAll(key).length !== 1) ||
      !["snsapi_base", "snsapi_userinfo"].includes(auth.searchParams.get("scope") || "") ||
      auth.searchParams.get("response_type") !== "code" ||
      !auth.searchParams.get("appid") ||
      redirect.origin !== walletPage.origin ||
      !["/redirect", walletBase + "/redirect", walletBase + "/login"].includes(redirect.pathname)) {
    throw new Error("Invalid WeChat authorization URL or callback route");
  }
  return { auth, redirect };
}

interface Pending {
  state: string;
  appId: string;
  wallet: string;
  returnUrl: string;
  expires: number;
  options: WalletLoginOptions;
  officialAppId?: string;
  userInfoRequested?: true;
  dappInitiated?: true;
  verifier?: string;
  secretKey?: string;
}

interface Callback extends Pending {
  code: string;
  error: string;
  ticket?: string;
}

export interface WechatAuthorizationCallback {
  code: string;
  state: string;
  dappInitiated?: true;
  ticket?: string;
  verifier?: string;
  secretKey?: string;
}

// The DApp retains the initiating route and login options across top-level navigation.
export class WechatRedirect {
  private callback: Callback | null = null;
  private failure = "";
  private departed = false;
  private key: string;
  private login: URL;

  constructor(private appId: string, walletBase: string) {
    this.key = "dc_wechat_pending:" + appId;
    this.login = new URL(walletBase.replace(/\/$/, "") + "/login");
    this.capture();
  }

  private capture(): void {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (!WECHAT_RETURN_PARAMS.some(key => url.searchParams.has(key))) return;
    // Another SDK instance on the same page may own this callback.
    let claimed = false;
    try {
      const raw = window.sessionStorage.getItem(this.key);
      if (!raw) return;
      const saved = JSON.parse(raw) as Pending;
      if (saved.appId !== this.appId || saved.wallet !== this.login.href) return;
      const state = url.searchParams.get("dc_wechat_state");
      if (saved.state !== state && state !== "") return;
      claimed = true;
      if (saved.state !== state || url.searchParams.getAll("dc_wechat_state").length !== 1 ||
          !/^[a-f0-9]{64}$/.test(saved.state) ||
          httpUrl(saved.returnUrl).origin !== url.origin ||
          !Number.isFinite(saved.expires) || saved.expires <= Date.now() ||
          typeof saved.options?.needQuickPassword !== "boolean") {
        throw new Error("微信登录回调无效或已过期，请重新登录");
      }
      const code = url.searchParams.get("dc_wechat_code") || "";
      const ticket = url.searchParams.get("dc_wechat_ticket") || "";
      if (saved.dappInitiated && ticket) {
        throw new Error("微信登录回调无效，请重新登录");
      }
      if (ticket && (!/^[a-f0-9]{64}$/.test(ticket) ||
          !/^[a-f0-9]{64}$/.test(saved.verifier || "") || !/^[a-f0-9]{64}$/.test(saved.secretKey || ""))) {
        throw new Error("Invalid wallet handoff");
      }
      const error = url.searchParams.get("dc_wechat_error") || "";
      if (["dc_wechat_code", "dc_wechat_ticket", "dc_wechat_error"].filter(key => url.searchParams.has(key)).length !== 1 ||
          [code, ticket, error].filter(Boolean).length !== 1 ||
          url.searchParams.getAll("dc_wechat_code").length > 1 || code === "authdeny" || code.length > 512) {
        throw new Error("微信授权未完成，请重新登录");
      }
      this.callback = { ...saved, code, error, ticket };
      console.info("[wechat] dapp.callback_captured", { hasCode: !!code, hasTicket: !!ticket, hasError: !!error });
      // Restore the exact original query and hash, including SPA routes.
      window.history.replaceState(window.history.state, "", saved.returnUrl);
    } catch (reason) {
      this.callback = null;
      this.failure = reason instanceof Error ? reason.message : "微信登录恢复失败";
      if (claimed) {
        for (const key of [...url.searchParams.keys()]) {
          if (WECHAT_RETURN_PARAMS.some(param => param === key) || key.startsWith("dc_wechat_callback_")) {
            url.searchParams.delete(key);
          }
        }
        window.history.replaceState(window.history.state, "", url.href);
      }
    } finally {
      // The code lives only in this instance after capture. Refresh requires a new login.
      if (claimed) {
        try { window.sessionStorage.removeItem(this.key); } catch { /* Storage may be disabled. */ }
      }
    }
  }

  hasCallback(): boolean { return !!this.callback || !!this.failure; }
  hasDeparted(): boolean { return this.departed; }

  cancelDeparture(): void {
    this.departed = false;
    try { window.sessionStorage.removeItem(this.key); } catch { /* Keep retry available when storage is blocked. */ }
  }

  resume(): Callback | null {
    if (this.failure) {
      const message = this.failure;
      this.failure = "";
      throw new Error(message);
    }
    if (this.callback && (this.callback.error || this.callback.expires <= Date.now())) {
      this.callback = null;
      throw new Error("微信授权未完成或已过期，请重新登录");
    }
    return this.callback;
  }

  clear(): void { this.callback = null; }

  begin(authorizationUrl: string, state: string, options: WalletLoginOptions, dappInitiated?: true): URL {
    const { auth, redirect } = parseWechatRedirect(authorizationUrl, state, this.login);
    const officialAppId = auth.searchParams.get("appid")!;
    const userInfo = auth.searchParams.get("scope") === "snsapi_userinfo";
    if (userInfo) {
      const previous = this.resume();
      if (dappInitiated || !previous?.code || previous.userInfoRequested || previous.state === state ||
          (previous.officialAppId && previous.officialAppId !== officialAppId)) {
        throw new Error("微信补充授权与原登录不匹配，请重新登录");
      }
    }
    const saved = this.saveDeparture(state, options, officialAppId, userInfo, dappInitiated);
    const bridge = new URL(redirect);
    bridge.searchParams.set("wechatRedirect", "1");
    bridge.hash = new URLSearchParams({ authorizationUrl, state, returnUrl: saved.returnUrl }).toString();
    return bridge;
  }

  beginFromDapp(wechatAppId: string, options: WalletLoginOptions): URL {
    const nonce = window.crypto.getRandomValues(new Uint8Array(32));
    const state = Array.from(nonce, byte => byte.toString(16).padStart(2, "0")).join("");
    const authorization = new URL("https://open.weixin.qq.com/connect/oauth2/authorize");
    authorization.search = new URLSearchParams({
      appid: wechatAppId,
      redirect_uri: new URL("/redirect", this.login).href,
      response_type: "code",
      scope: "snsapi_base",
      state,
    }).toString();
    authorization.hash = "wechat_redirect";
    return this.begin(authorization.href, state, options, true);
  }

  private saveDeparture(state: string, options: WalletLoginOptions, officialAppId: string, userInfo: boolean, dappInitiated?: true): Pending {
    const returnUrl = httpUrl(window.location.href);
    for (const key of WECHAT_RETURN_PARAMS) {
      if (returnUrl.searchParams.has(key)) returnUrl.searchParams.delete(key);
    }
    const saved: Pending = {
      state, appId: this.appId, wallet: this.login.href, returnUrl: returnUrl.href,
      expires: Date.now() + WECHAT_REDIRECT_TTL,
      options: { needQuickPassword: options.needQuickPassword !== false, loginMethod: "wechat" },
      officialAppId, userInfoRequested: userInfo || undefined, dappInitiated,
    };
    window.sessionStorage.setItem(this.key, JSON.stringify(saved));
    if (window.sessionStorage.getItem(this.key) !== JSON.stringify(saved)) {
      throw new Error("无法保存微信登录状态，请允许会话存储后重试");
    }
    this.departed = true;
    return saved;
  }
}
