import {
  isIframeOpen,
  shouldReturnUserInfo,
  walletIframeOpenFlag,
  walletOrigin,
  walletUrl,
  walletWindowName,
  wechatOfficialAppId,
} from "../../common/define";
import { DCContext } from "../../../lib/interfaces/DCContext";
import { WechatRedirect, WECHAT_RETURN_PARAMS } from "../../common/wechat-redirect";
import type { WechatAuthorizationCallback } from "../../common/wechat-redirect";
import { showWechatLogin } from "./wechat-login";
import type {
  Account,
  AccountInfo,
  WalletLoginOptions,
  EIP712SignReqMessage,
  RawDigestSignReqMessage,
  SendMessage,
  SignReqMessage,
  SignResponseMessage,
} from "../../common/types/types";

const appOrigin = typeof window !== "undefined" ? window.location.origin : ""; //"http://localhost:3002"
const appUrl = typeof window !== "undefined" ? (() => {
  const url = new URL(window.location.href);
  for (const key of WECHAT_RETURN_PARAMS) {
    if (url.searchParams.has(key)) url.searchParams.delete(key);
  }
  return url.href;
})() : "";

const localStorageKey_dcwallet_opener = "dcwallet_opener";
const timeout = 3000;
const walletConnectTimeout = 300000;
// 错误定义
export class WalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletError";
  }
}
export const Errors = {};

export class WalletManager {
  private context: DCContext;
  private wechatRedirect: WechatRedirect;
  private wechatAppId: string;
  private walletWindow: Window | null = null;
  private iframeId: string = "dcIframeId";
  private walletIframeId: string = "dcWalletIframeId";
  private channelPort2: MessagePort | null = null;
  private iframeLoaded = false;
  private readonly bridgeVersion = "2";
  private readonly bridgeCacheKey = `dc_wallet_bridge_${walletUrl}_v${this.bridgeVersion}`;
  private bridgeRetry = "";
  private bridgeInitPromise: Promise<boolean> | null = null;
  private walletIframeLoadPromise: Promise<boolean> | null = null;
  private pendingLogin: { appId: string; account?: Account; remember: boolean } | null = null;
  private openConnectPromise: Promise<Account> | null = null;
  private openConnectOptions: WalletLoginOptions | null = null;
  private messageListener: ((event: MessageEvent) => void) | null = null;
  private walletChannelSetup: Promise<void> | null = null;
  constructor(context: DCContext) {
    this.context = context;
    this.wechatAppId = context.appInfo.appId;
    this.wechatRedirect = new WechatRedirect(context.appInfo.appId, walletUrl);
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pageshow", event => {
        // Back may restore the old DApp and its waiting iframe from the browser cache.
        // Reinitialize instead of leaving the pre-navigation login spinner running.
        if (event.persisted && this.wechatRedirect.hasDeparted()) window.location.reload();
      });
    }
  }

  private syncWechatApp(): void {
    // setAppInfo() may be called after the SDK's wallet module initializes.
    if (this.wechatAppId !== this.context.appInfo.appId) {
      this.wechatAppId = this.context.appInfo.appId;
      this.wechatRedirect = new WechatRedirect(this.wechatAppId, walletUrl);
    }
  }

  private isWechatH5(): boolean {
    if (typeof window === "undefined" || window.top !== window || typeof navigator === "undefined") return false;
    // 微信浏览器和小程序 WebView 共享登录方式选择弹框及公众号授权。
    return /MicroMessenger/i.test(navigator.userAgent);
  }

  resolveLoginOptions(options: WalletLoginOptions = {}): WalletLoginOptions {
    this.syncWechatApp();
    return this.effectiveLoginOptions(options, this.wechatRedirect.resume()?.options);
  }

  private defaultLoginMethod(): "phone" | "wechat" {
    const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
    return !/MicroMessenger/i.test(ua) && /Android|iPhone|iPad|iPod|HarmonyOS|Mobile/i.test(ua)
      ? "phone"
      : "wechat";
  }

  // 仅用于选择入口，退出会话后仍需由钱包验证本地凭据。
  private passwordLoginFallback?: { key: string; enabled: boolean };

  private get passwordLoginKey(): string {
    return "dc_wallet_password_" + JSON.stringify([walletOrigin, this.context.appInfo.appId]);
  }

  private lastLoginWasPassword(): boolean {
    const key = this.passwordLoginKey;
    if (this.passwordLoginFallback?.key === key) return this.passwordLoginFallback.enabled;
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  }

  private validLoginMethod(value: unknown): WalletLoginOptions["loginMethod"] {
    return value === "phone" || value === "password" || value === "wechat" ? value : undefined;
  }

  // 登录方式与快捷密码策略归一化：
  // 微信登录（公众号网页授权 / 小程序 web-view / 桌面扫码）和手机号验证码登录，本身
  // 都已经包含一次强验证（微信授权 / 短信验证码），再要求设置或校验本地快捷密码属于
  // 双重验证，所以这两种登录直接关掉快捷密码。只有账号密码登录保留调用方传的策略。
  private effectiveLoginOptions(options: WalletLoginOptions = {}, pending?: WalletLoginOptions): WalletLoginOptions {
    // 回跳沿用发起授权时的方式。任一端明确关闭自动登录都不得保存。
    const rememberLogin = options.rememberLogin !== false && pending?.rememberLogin !== false;
    if (pending) options = { ...options, ...pending };
    // 未指定时保留空值，直到生成 URL / 连接消息时再填浏览器默认入口。
    // 这样钱包能区分默认入口与调用方明确选择的微信或手机号。
    if (!pending && !options.loginMethod && this.lastLoginWasPassword()) {
      return { ...options, loginMethod: "password", needQuickPassword: true, rememberLogin };
    }
    const loginMethod = this.validLoginMethod(options.loginMethod);
    return {
      ...options,
      loginMethod,
      rememberLogin,
      needQuickPassword: loginMethod === "password" ? options.needQuickPassword !== false : false,
    };
  }

  private getWalletPageUrl(options: WalletLoginOptions = {}, callback?: WechatAuthorizationCallback): string {
    const pageUrl = new URL(`${walletUrl.replace(/\/$/, "")}/${callback ? "login" : "home"}`);
    pageUrl.searchParams.set("origin", appOrigin);
    pageUrl.searchParams.set("appId", this.context.appInfo.appId);
    pageUrl.searchParams.set("loginMethod", options.loginMethod || this.defaultLoginMethod());
    pageUrl.searchParams.set("needQuickPassword", String(options.needQuickPassword !== false));
    if (options.loginMethod === "phone" || options.loginMethod === "wechat") {
      pageUrl.searchParams.set("method", options.loginMethod);
    }
    if (callback) {
      if (callback.ticket) pageUrl.searchParams.set("wechatHandoff", "1");
      else pageUrl.searchParams.set("code", callback.code);
      pageUrl.searchParams.set("state", callback.state);
      if (callback.dappInitiated) {
        pageUrl.searchParams.set("wechatBrowserState", "1");
        if (isIframeOpen()) pageUrl.searchParams.set("wechatCallback", "1");
      }
      pageUrl.searchParams.set("method", "wechat");
      pageUrl.searchParams.set("wechatReturning", "1");
    }

    const theme =
      typeof globalThis !== "undefined"
        ? (globalThis as { dc_wallet_theme?: unknown }).dc_wallet_theme
        : undefined;
    if (theme === "light" || theme === "dark") {
      pageUrl.searchParams.set("dc_wallet_theme", theme);
    }

    const themeColor = this.context.appInfo.themeColor;
    if (
      typeof themeColor === "string" &&
      /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(themeColor)
    ) {
      pageUrl.searchParams.set("themeColor", themeColor);
    }

    return pageUrl.toString();
  }

  async init(deferWechatBridge = true): Promise<boolean> {
    if (deferWechatBridge && this.isWechatH5()) return true;
    const pending = this.bridgeInitPromise ?? this.initBridge();
    this.bridgeInitPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.bridgeInitPromise === pending) this.bridgeInitPromise = null;
    }
  }

  private async initBridge(): Promise<boolean> {
    // Check if we are in a browser environment with document access
    if (typeof document === "undefined") {
      console.warn(
        "WalletManager: document is undefined, skipping iframe initialization.",
      );
      return true; // or false, depending on if we want to signal failure or just skip
    }

    const that = this;

    const needsBridgeIframe =
      walletIframeOpenFlag &&
      appOrigin.indexOf(walletOrigin) === -1 &&
      (!document.getElementById(that.iframeId) || !that.iframeLoaded);
    if (needsBridgeIframe) {
      return new Promise(resolve => {
        let iframe = document.getElementById(
          that.iframeId,
        ) as HTMLIFrameElement;
        if (!iframe) {
          iframe = document.createElement("iframe");
          iframe.id = that.iframeId;
        }
        // This hidden iframe only initializes the wallet message channel. It must
        // never be able to trigger a camera or microphone permission prompt.
        iframe.allow = "camera 'none'; microphone 'none'";
        // (iframe as any).credentialless = true; // iframe和父窗口不可传递cookies等凭证，符合安全规则
        iframe.style.width = "1px";
        iframe.style.height = "1px";
        if (typeof window !== "undefined" && !this.messageListener) {
          this.messageListener = (event) => that.listenFromWallet(event);
          window.addEventListener("message", this.messageListener);
        }
        let settled = false;
        const finish = (ready: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          iframe.onload = null;
          iframe.onerror = null;
          that.iframeLoaded = ready;
          if (!ready) {
            iframe.remove();
            that.reportWalletFailure("钱包初始化页面加载失败，请检查网络后重试");
          }
          resolve(ready);
        };
        const timer = setTimeout(() => finish(false), 15000);
        iframe.onload = () => {
          iframe.style.display = "none";
          void that.initConfig(that, 15000).then(finish, () => finish(false));
        };
        iframe.onerror = () => finish(false);
        // 旧版入口 HTML 曾被长期缓存。协议变更时更新版本号，避免加载不支持 rememberLogin 的旧桥。
        const bridgeUrl = new URL(`${walletUrl.replace(/\/$/, "")}/iframe/`);
        bridgeUrl.searchParams.set("parentOrigin", appOrigin);
        bridgeUrl.searchParams.set("bridgeVersion", that.bridgeVersion);
        // 微信回跳会重建 SDK，沿用已确认可用的入口，避免再次命中旧 HTML。
        let retry = that.bridgeRetry;
        if (!retry) {
          try { retry = localStorage.getItem(that.bridgeCacheKey) || ""; } catch {}
        }
        if (/^\d{1,16}$/.test(retry)) bridgeUrl.searchParams.set("bridgeRetry", retry);
        iframe.src = bridgeUrl.href;
        document.body.appendChild(iframe);
      });
    } else {
      return true;
    }
  }
  // iframe加载完成后，发送初始化配置
  async initConfig(that: WalletManager, timeoutMs = 50000): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const message = {
        type: "init",
        data: {
          appId: this.context.appInfo.appId,
          appName: this.context.appInfo.appName,
          appIcon: this.context.appInfo.appIcon,
          appVersion: this.context.appInfo.appVersion,
          appUrl: appUrl,
          themeColor: this.context.appInfo.themeColor,
        },
      };
      that
        .sendMessageToIframe(message, timeoutMs, false)
        .then((response) => {
          if (!response || !response.data || !response.data.data) {
            console.warn("initConfig response is null");
            resolve(false);
            return;
          }
          const data = response.data?.data;
          if (data.success === false) {
            console.warn("initConfig error", message);
            resolve(false);
            return;
          }
          resolve(true);
        })
        .catch((error) => {
          console.warn("initConfig error", error);
          resolve(false);
        });
    });
  }

  //等待钱包页面加载完成
  waitForWalletLoaded = async (
    walletWindow: Window | null,
    timeout: number,
  ) => {
    // localStorage中获取是否支持window.opener
    let openerFlag = null;
    if (typeof localStorage !== "undefined") {
      openerFlag = localStorage.getItem(localStorageKey_dcwallet_opener);
    }

    let waitTimeCount = 1;
    if (openerFlag == "true") {
      waitTimeCount = 3;
    }
    // 开启定时器500ms检查一次,第一次等待1.5秒,如果没有加载完成,则发送轮询请求
    return new Promise((resolve) => {
      let messageChannel = new MessageChannel();
      const onMessage = (event: MessageEvent) => {
        const message = event.data;
        if (message.type === "walletLoaded") {
          clearInterval(interval);
          clearTimeout(timeoutHandle);
          messageChannel.port1.close();
          if (typeof window !== "undefined") {
            window.removeEventListener("message", listenForWalletLoaded);
          }
          resolve(true);
        }
      };
      messageChannel.port1.onmessage = onMessage;
      const checkMessage = {
        type: "checkWalletLoaded",
        origin: appOrigin,
      };
      let walletLoadedFlag = false;
      const listenForWalletLoaded = (event: MessageEvent) => {
        //判断消息来源
        if (event.origin !== walletOrigin) {
          return;
        }
        if (event.source != null && event.source != walletWindow) {
          //非当前操作打开的窗口
          return;
        }
        const data = event.data;
        if (!data.type) {
          //非钱包插件
          return;
        }
        if (data.type === "walletLoaded") {
          //钱包加载完成
          walletLoadedFlag = true;
          if (typeof localStorage !== "undefined") {
            localStorage.setItem(localStorageKey_dcwallet_opener, "true");
          }
          clearInterval(interval);
          clearTimeout(timeoutHandle);
          messageChannel.port1.close();
          if (typeof window !== "undefined") {
            window.removeEventListener("message", listenForWalletLoaded);
          }
          resolve(true);
        }
      };

      //添加监听事件
      if (typeof window !== "undefined") {
        window.addEventListener("message", listenForWalletLoaded);
      }
      const interval = setInterval(() => {
        if (walletLoadedFlag) {
          clearInterval(interval);
          messageChannel.port1.close();
        } else {
          if (waitTimeCount > 0) {
            waitTimeCount--;
          } else {
            try {
              walletWindow?.postMessage(checkMessage, walletOrigin, [
                messageChannel.port2,
              ]);
            } catch (e) {
              //不做处理
              // 提示错误
              console.log("错误", e);
              if (messageChannel) {
                messageChannel.port1.close();
              }
              messageChannel = new MessageChannel();
              messageChannel.port1.onmessage = onMessage;
            }
          }
        }
      }, 500);
      //添加超时处理
      const timeoutHandle = setTimeout(() => {
        clearInterval(interval);
        messageChannel.port1.close();
        window.removeEventListener("message", listenForWalletLoaded);
        resolve(false);
      }, timeout);
    });
  };

  // 打开钱包iframe窗口
  private hideWalletOnLoad(url: string): boolean {
    const query = new URL(url).searchParams;
    return query.has("wechatHandoff") || query.get("wechatCallback") === "1";
  }

  async openWalletIframe(pageUrl?: string): Promise<boolean> {
    const walletPageUrl = pageUrl || this.getWalletPageUrl();
    const walletIframe = document.getElementById(
      this.walletIframeId,
    ) as HTMLIFrameElement;
    if (walletIframe) {
      if (walletIframe.src === walletPageUrl) {
        return true;
      }
      if (this.walletIframeLoadPromise) {
        return this.walletIframeLoadPromise;
      }

      this.walletIframeLoadPromise = new Promise((resolve) => {
        let settled = false;
        let loadTimeout: ReturnType<typeof setTimeout> | undefined;
        const settle = (result: boolean) => {
          if (settled) {
            return;
          }
          settled = true;
          if (loadTimeout) {
            clearTimeout(loadTimeout);
          }
          this.walletIframeLoadPromise = null;
          resolve(result);
        };
        walletIframe.onload = () => settle(true);
        walletIframe.onerror = () => {
          this.reportWalletFailure("钱包页面加载失败，请检查网络后重试");
          settle(false);
        };
        loadTimeout = setTimeout(() => {
          if (settled) {
            return;
          }
          this.reportWalletFailure("钱包页面加载超时，请检查网络后重试");
          settle(false);
        }, 15000);
        walletIframe.style.display = this.hideWalletOnLoad(walletPageUrl) ? "none" : "block";
        walletIframe.src = walletPageUrl;
      });
      return this.walletIframeLoadPromise;
    }
    if (this.walletIframeLoadPromise) {
      return this.walletIframeLoadPromise;
    }

    this.walletIframeLoadPromise = new Promise((resolve) => {
      let settled = false;
      let loadTimeout: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        if (loadTimeout) {
          clearTimeout(loadTimeout);
        }
        this.walletIframeLoadPromise = null;
        resolve(result);
      };
      // html添加iframe标签，id是dcWalletIframe
      const iframe = document.createElement("iframe");
      iframe.id = this.walletIframeId;

      iframe.onload = async () => {
        settle(true);
      };
      iframe.onerror = (error) => {
        console.warn("openWallet error", error);
        iframe.remove();
        this.reportWalletFailure("钱包页面加载失败，请检查网络后重试");
        settle(false);
      };
      loadTimeout = setTimeout(() => {
        if (settled) {
          return;
        }
        iframe.remove();
        this.reportWalletFailure("钱包页面加载超时，请检查网络后重试");
        settle(false);
      }, 15000);
      iframe.src = walletPageUrl;
      iframe.allow =
        "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture;publickey-credentials-create; publickey-credentials-get";

      // iframe.sandbox = "allow-scripts allow-forms allow-same-origin";
      // 直接设置 iframe 的样式以覆盖整个页面
      // 最大可能的 z-index
      iframe.style.cssText = `
          z-index: 2147483647;
          position: fixed;
          top: 0;
          right: 0;
          bottom: 0;
          left: 0;
          width: 100%;
          height: 100%;
          background-color: #fff;
          border: none;
          display: block;

          isolation: isolate;
          transform: translateZ(0);
        `;
      if (this.hideWalletOnLoad(walletPageUrl)) iframe.style.display = "none";
      iframe.allowFullscreen = true;
      document.body.appendChild(iframe);
    });
    return this.walletIframeLoadPromise;
  }

  async removeWalletIframe() {
    const walletIframe = document.getElementById(
      this.walletIframeId,
    ) as HTMLIFrameElement;
    if (walletIframe) {
      document.body.removeChild(walletIframe);
    }
  }

  /**
   * 打开钱包页面并延迟发送消息（等待 wallet-web JS 初始化）
   * @returns 是否成功打开钱包页面
   */
  private async openWalletAndSend(msg: any): Promise<boolean> {
    if (isIframeOpen()) {
      const ok = await this.openWalletIframe(this.getWalletPageUrl());
      if (!ok) return false;
    } else {
      this.walletWindow = window.open(
        this.getWalletPageUrl(),
        walletWindowName,
      );
      if (!this.walletWindow) return false;
    }

    // 等待 wallet-web JS 监听器就绪后再发送
    await new Promise<void>((resolve) =>
      setTimeout(resolve, isIframeOpen() ? 100 : 200),
    );

    if (isIframeOpen()) {
      const iframe = document.getElementById(
        this.walletIframeId,
      ) as HTMLIFrameElement;
      iframe?.contentWindow?.postMessage(msg, walletOrigin);
    } else if (this.walletWindow) {
      this.walletWindow.postMessage(msg, walletOrigin);
    }
    return true;
  }

  /**
   * 初始化 iframe 通道并打开钱包页面（connect / signMessage / signEIP712Message 共用）
   * @returns null 表示成功，否则返回错误
   */
  private async openWalletForChannel(options: WalletLoginOptions = {}, callback?: WechatAuthorizationCallback): Promise<WalletError | null> {
    try {
      await this.initCommChannel();
    } catch (error) {
      return error instanceof WalletError
        ? error
        : new WalletError(String(error));
    }

    if (isIframeOpen()) {
      const ok = await this.openWalletIframe(this.getWalletPageUrl(options, callback));
      if (!ok) {
        this.channelPort2 = null;
        return new WalletError("openWalletIframe error");
      }
    } else {
      this.walletWindow = window.open(
        this.getWalletPageUrl(options, callback),
        walletWindowName,
      );
      if (!this.walletWindow) {
        this.channelPort2 = null;
        const err = new WalletError("钱包窗口被浏览器拦截，请允许弹窗后重试");
        this.reportWalletFailure(err.message);
        return err;
      }
    }
    return null;
  }

  async openConnect(
    accountInfo: AccountInfo = {} as AccountInfo,
    options: WalletLoginOptions = {},
  ): Promise<Account> {
    this.syncWechatApp();
    const resumed = this.wechatRedirect.resume();
    const requestOptions = this.effectiveLoginOptions(options, resumed?.options);
    if (this.openConnectPromise) {
      if (this.openConnectOptions?.needQuickPassword !== requestOptions.needQuickPassword ||
          this.openConnectOptions?.rememberLogin !== requestOptions.rememberLogin ||
          !!this.openConnectOptions?.requireEvmAddress !== !!requestOptions.requireEvmAddress ||
          this.openConnectOptions?.loginMethod !== requestOptions.loginMethod) {
        throw new WalletError("已有登录请求正在进行，请等待完成后使用其他登录选项");
      }
      return this.openConnectPromise;
    }

    this.openConnectOptions = requestOptions;
    const connectPromise = this.openConnectInternal(accountInfo, requestOptions, resumed || undefined);
    this.openConnectPromise = connectPromise;
    try {
      return await connectPromise;
    } finally {
      if (this.openConnectPromise === connectPromise) {
        this.openConnectPromise = null;
        this.openConnectOptions = null;
        if (resumed) this.wechatRedirect.clear();
      }
    }
  }

  private async openConnectInternal(
    accountInfo: AccountInfo = {} as AccountInfo,
    options: WalletLoginOptions = {},
    callback?: WechatAuthorizationCallback,
  ): Promise<Account> {
    const accept = this.beginWalletLogin(options.rememberLogin === true);
    try {
      if (!callback && (options.loginMethod || this.defaultLoginMethod()) === "wechat" && this.isWechatH5()) {
        const choice = await showWechatLogin(this.context.appInfo, () => {
          if (this.wechatRedirect.hasDeparted()) throw new WalletError("微信授权正在跳转，请稍候");
          try {
            window.location.assign(this.wechatRedirect.beginFromDapp(wechatOfficialAppId, options).href);
          } catch (error) {
            this.wechatRedirect.cancelDeparture();
            throw error;
          }
        });
        if (choice === "cancel") throw new WalletError("已取消登录");
        options = { ...options, loginMethod: "phone" };
      }
      const err = await this.openWalletForChannel(options, callback);
      if (err) throw err;
      const response = await this.sendMessageToIframe({
        type: "connect",
        data: {
          origin: appOrigin,
          accountInfo: accountInfo || {},
          shouldReturnUserInfo: shouldReturnUserInfo || false,
          attach: callback?.ticket ? JSON.stringify({ wechatHandoff: { ticket: callback.ticket, verifier: callback.verifier, secretKey: callback.secretKey, state: callback.state } }) : "",
          themeColor: this.context.appInfo.themeColor,
          needQuickPassword: options.needQuickPassword !== false,
          rememberLogin: options.rememberLogin,
          loginMethod: options.loginMethod || this.defaultLoginMethod(),
        },
      }, walletConnectTimeout);
      if (!response?.data?.data) throw new WalletError("openConnect response is null");
      const data = response.data.data;
      if (data.success === false) throw new WalletError(this.getWalletErrorMessage(data, "钱包连接失败"));
      if (!data.message?.appAccount) throw new WalletError("openConnect appAccount is null");
      return accept(data.message);
    } catch (error) {
      console.warn("openConnect error", error);
      throw error instanceof WalletError ? error : new WalletError("openConnect error");
    } finally {
      this.channelPort2 = null;
    }
  }

  // 打开钱包页面进行存储套餐续订
  async openStoragePurchase(): Promise<boolean> {
    return new Promise(async (resolve) => {
      const opened = await this.openWalletAndSend({
        type: "renewStorage",
        origin: appOrigin,
        data: {
          appId: this.context.appInfo.appId,
          appName: this.context.appInfo.appName,
          appIcon: this.context.appInfo.appIcon,
          appVersion: this.context.appInfo.appVersion,
          appUrl: appUrl,
          themeColor: this.context.appInfo.themeColor,
        },
      });
      if (!opened) {
        resolve(false);
        return;
      }

      let settled = false;

      const cleanup = () => {
        settled = true;
        clearTimeout(timeoutId);
        window.removeEventListener("message", handler);
      };

      const handler = (event: MessageEvent) => {
        if (event.origin !== walletOrigin) return;
        const msg = event.data;
        if (msg?.type === "renewStorageResult") {
          cleanup();
          if (isIframeOpen()) {
            this.removeWalletIframe();
          }
          resolve(msg?.data?.success === true);
        }
      };

      const timeoutId = setTimeout(() => {
        if (!settled) {
          cleanup();
          resolve(false);
        }
      }, walletConnectTimeout);

      window.addEventListener("message", handler);
    });
  }

  hasWechatCallback(): boolean {
    this.syncWechatApp();
    return this.wechatRedirect.hasCallback();
  }

  async getLoginInfo(options: WalletLoginOptions = {}): Promise<Account> {
    // A fresh OAuth callback must never be replaced by a cached account login.
    if (this.hasWechatCallback()) return this.openConnect({} as AccountInfo, options);
    // 未匹配本应用的回调仍在地址栏中，保留给所属实例，禁止误恢复旧账号。
    if (typeof window !== "undefined" && WechatRedirect.hasReturnParams(new URL(window.location.href))) {
      throw new WalletError("微信登录回调不匹配或已过期，请重新登录");
    }
    if (options.rememberLogin === false) {
      throw new WalletError("此应用需要重新登录");
    }
    if (this.openConnectPromise) throw new WalletError("已有登录请求正在进行，请等待完成后重试");
    const accept = this.beginWalletLogin(false);
    try {
      let data = await this.readRememberedLogin();
      // 旧桥只检查 needQuickPassword，甚至在读取凭据之前就拒绝恢复。
      // 只重载一次隐藏桥，不能切换到旧版明文缓存，也不能打断正在进行的登录。
      if (data.success === false && data.message === "fresh account login required" &&
          !this.bridgeRetry && !this.openConnectPromise && !this.context.userInfo) {
        this.bridgeRetry = String(Date.now());
        this.channelPort2?.close();
        this.channelPort2 = null;
        this.iframeLoaded = false;
        document.getElementById(this.iframeId)?.remove();
        data = await this.readRememberedLogin();
        if (data.success === true || data.message === "not logined") {
          try { localStorage.setItem(this.bridgeCacheKey, this.bridgeRetry); } catch {}
        }
      }
      if (data.success === false) {
        throw new WalletError(this.getWalletErrorMessage(data, "获取钱包登录信息失败"));
      }
      if (!data.message?.appAccount) throw new WalletError("getLoginInfo appAccount is null");
      return accept(data.message);
    } finally {
      // 后发的手动登录可能已建立自己的钱包通道。
      if (!this.openConnectPromise) this.channelPort2 = null;
    }
  }

  private async readRememberedLogin() {
    await this.initCommChannel();
    const response = await this.sendMessageToIframe({
      type: "getLoginInfo",
      data: { needQuickPassword: false, rememberLogin: true },
    }, 10000, false);
    const data = response?.data?.data;
    if (!data) throw new WalletError("getLoginInfo response is null");
    return data;
  }

  // 手动登录和恢复都要确认实际登录方式，只有手动登录可以新增或撤销凭据。
  private beginWalletLogin(remember: boolean) {
    const pending: NonNullable<typeof this.pendingLogin> = { appId: this.context.appInfo.appId, remember };
    this.pendingLogin = pending;
    return (account: Account): Account => {
      if (this.pendingLogin !== pending || pending.appId !== this.context.appInfo.appId) {
        throw new WalletError("登录状态已变更，请重新登录");
      }
      account.loginMethod = this.validLoginMethod(account.loginMethod);
      pending.account = account;
      return account;
    };
  }

  async confirmWalletLogin(account: Account): Promise<void> {
    const pending = this.pendingLogin;
    if (pending?.account !== account || pending.appId !== this.context.appInfo.appId) return;
    this.pendingLogin = null;
    // 只按钱包实际完成的登录方式更新入口偏好。旧会话缺少方式时保留原选择。
    const method = this.validLoginMethod(account.loginMethod);
    if (method) {
      const key = this.passwordLoginKey;
      const enabled = method === "password";
      try {
        if (enabled) localStorage.setItem(key, "1");
        else localStorage.removeItem(key);
        this.passwordLoginFallback = undefined;
      } catch {
        // 禁止持久化的 WebView 在本页面退出后也可优先打开钱包。
        this.passwordLoginFallback = { key, enabled };
      }
    }
    // 新桥验签后直接保存。兼容仍需在获取令牌后确认的上一版钱包桥。
    if (!pending.remember || account.loginRemembered !== false) return;
    try {
      await this.setRememberLogin(true, account.appAccount);
      account.loginRemembered = true;
    } catch {
      // WebView 禁止持久化时，已验证的当前登录仍可使用。
      account.loginRemembered = false;
    }
  }

  // 仅撤销刚刚保存、但未通过 DC 登录检查的账号。普通刷新遇到网络错误时保留原会话。
  async rollbackWalletLogin(account: Account): Promise<void> {
    const pending = this.pendingLogin;
    if (pending?.account !== account || pending.appId !== this.context.appInfo.appId) return;
    this.pendingLogin = null;
    if (!pending.remember || account.loginRemembered !== true) return;
    await this.setRememberLogin(false);
    account.loginRemembered = false;
  }

  async setRememberLogin(enabled: boolean, appAccount = this.context.publicKey?.raw): Promise<void> {
    this.pendingLogin = null;
    if (enabled && !appAccount) throw new WalletError("请先登录钱包");
    const response = await this.sendMessageToIframe({
      type: "setRememberLogin", data: enabled ? { enabled, appAccount } : { enabled },
    }, 10000, false);
    if (response?.data?.data?.success !== true) throw new WalletError("无法更新自动登录设置");
  }

  // 退出时等待钱包清除已保存的登录，避免刷新后恢复刚退出的账号。
  exitLogin = async (): Promise<boolean> => {
    this.pendingLogin = null;
    const localOnly = this.context.privateKey && !this.iframeLoaded;
    this.context.privateKey = undefined;
    this.context.publicKey = undefined;
    if (localOnly) return true;

    const response = await this.sendMessageToIframe({ type: "exit" }, 10000);
    const data = response?.data?.data;
    if (!data) throw new WalletError("exitLogin response is null");
    if (data.success === false) throw new WalletError(this.getWalletErrorMessage(data, "退出钱包失败"));
    return true;
  };

  /**
   * 用私钥解密数据
   * @param payload 需要解密的数据
   * @returns 解密结果
   */

  decrypt = (payload: Uint8Array): Promise<Uint8Array> => {
    return new Promise((resolve, reject) => {
      const message = {
        type: "decrypt",
        data: {
          message: payload,
        },
      };
      this.sendMessageToIframe(message, 60000)
        .then((response) => {
          if (!response || !response.data || !response.data.data) {
            console.warn("decrypt response is null");
            reject(new WalletError("decrypt response is null"));
            return;
          }
          const data = response.data?.data;
          const messageData = data.message;
          if (data.success === false) {
            reject(
              new WalletError(this.getWalletErrorMessage(data, "钱包解密失败")),
            );
            return;
          }
          if (!messageData) {
            console.warn("decrypt error", message);
            reject(new WalletError("decrypt messageData is null"));
            return;
          }
          resolve(messageData);
        })
        .catch((error) => {
          console.warn("decrypt error", error);
          reject(error);
        });
    });
  };

  /**
   * 签名方法
   * @param payload 需要签名的数据
   * @returns 签名结果
   */
  sign = (payload: Uint8Array): Promise<Uint8Array> => {
    return new Promise((resolve, reject) => {
      // 每100ms发送一次消息,直到钱包加载完成
      const message = {
        type: "sign",
        data: {
          message: payload,
        },
      };
      this.sendMessageToIframe(message, 60000)
        .then((response) => {
          if (!response || !response.data || !response.data.data) {
            console.warn("sign response is null");
            reject(new WalletError("sign response is null"));
            return;
          }
          const data = response.data?.data;
          const messageData = data.message;
          if (data.success === false) {
            reject(
              new WalletError(this.getWalletErrorMessage(data, "钱包签名失败")),
            );
            return;
          }
          if (!messageData) {
            console.warn("sign error", message);
            reject(new WalletError("sign messageData is null"));
            return;
          }
          resolve(messageData);
        })
        .catch((error) => {
          console.warn("sign error", error);
          reject(error);
        });
    });
  };

  // 签名普通消息
  async signMessage(data: SignReqMessage): Promise<SignResponseMessage | null> {
    return new Promise(async (resolve, reject) => {
      if (!this.context) {
        console.log("未连接钱包");
        reject(new WalletError("未连接钱包"));
        return;
      }

      const err = await this.openWalletForChannel();
      if (err) {
        reject(err);
        return;
      }

      const message = {
        type: "signMessage",
        data,
      };
      this.sendMessageToIframe(message, 60000)
        .then((response: MessageEvent | null) => {
          if (!response || !response.data || !response.data.data) {
            console.warn("signMessage response is null");
            this.channelPort2 = null;
            reject(new WalletError("signMessage response is null"));
            return;
          }
          const data = response.data?.data;
          const messageData = data.message;
          if (data.success === false) {
            this.channelPort2 = null;
            reject(
              new WalletError(this.getWalletErrorMessage(data, "消息签名失败")),
            );
            return;
          }
          if (!messageData) {
            console.warn("signMessage error", message);
            this.channelPort2 = null;
            reject(new WalletError("signMessage messageData is null"));
            return;
          }
          this.channelPort2 = null;
          resolve(messageData);
        })
        .catch((error) => {
          console.warn("signMessage error", error);
          this.channelPort2 = null;
          reject(error);
        });
      //   }
      // });
    });
  }

  async signRawDigest(
    data: RawDigestSignReqMessage,
  ): Promise<SignResponseMessage | null> {
    if (!this.context) {
      throw new WalletError("未连接钱包");
    }
    const localWallet = this.getLocalWalletBridge();
    if (localWallet?.dcWalletSignRawDigest) {
      const signature = await localWallet.dcWalletSignRawDigest(
        data.data.digest,
        data.data.ethAccount,
      );
      return { success: true, signature };
    }
    if (isIframeOpen()) {
      await this.initCommChannel();
      if (!(await this.openWalletIframe())) {
        throw new WalletError("openWalletIframe error");
      }
    } else {
      await this.openWalletWindowAndInitChannel();
    }

    const response = await this.sendMessageToIframe(
      { type: "signRawDigest", data },
      60000,
      true,
      !isIframeOpen(),
    );
    const responseData = response?.data?.data;
    if (!responseData) {
      throw new WalletError("signRawDigest response is null");
    }
    if (responseData.success === false) {
      throw new WalletError(
        this.getWalletErrorMessage(responseData, "交易签名失败"),
      );
    }
    if (!responseData.signature) {
      throw new WalletError("signRawDigest signature is null");
    }
    return responseData;
  }

  async getEvmAccount(): Promise<string> {
    const localWallet = this.getLocalWalletBridge();
    if (localWallet?.dcWalletGetEvmAccount) {
      return localWallet.dcWalletGetEvmAccount();
    }
    if (isIframeOpen()) {
      await this.initCommChannel();
    } else {
      await this.openWalletWindowAndInitChannel();
    }
    const response = await this.sendMessageToIframe(
      { type: "getEvmAccount" },
      10000,
      true,
      !isIframeOpen(),
    );
    const account = response?.data?.data?.account;
    if (!/^0x[0-9a-fA-F]{40}$/.test(account || "")) {
      throw new WalletError("钱包当前账户无效");
    }
    return account;
  }

  private getLocalWalletBridge(): {
    dcWalletGetEvmAccount?: () => Promise<string>;
    dcWalletSignRawDigest?: (
      digest: string,
      ethAccount: string,
    ) => Promise<string>;
  } | null {
    if (typeof window === "undefined") {
      return null;
    }
    const localWallet = window as unknown as {
      dcWalletGetEvmAccount?: () => Promise<string>;
      dcWalletSignRawDigest?: (
        digest: string,
        ethAccount: string,
      ) => Promise<string>;
    };
    if (
      !localWallet.dcWalletGetEvmAccount ||
      !localWallet.dcWalletSignRawDigest
    ) {
      return null;
    }
    return localWallet;
  }

  // 签名EIP712消息
  async signEIP712Message(
    data: EIP712SignReqMessage,
  ): Promise<SignResponseMessage | null> {
    return new Promise(async (resolve, reject) => {
      if (!this.context) {
        console.log("未连接钱包");
        reject(new WalletError("未连接钱包"));
        return;
      }

      const err = await this.openWalletForChannel();
      if (err) {
        reject(err);
        return;
      }

      const message = {
        type: "signEIP712Message",
        data: data,
      };
      this.sendMessageToIframe(message, 60000)
        .then((response) => {
          if (!response || !response.data || !response.data.data) {
            console.warn("signEIP712Message response is null");
            this.channelPort2 = null;
            reject(new WalletError("signEIP712Message response is null"));
            return;
          }
          const data = response.data?.data;
          const messageData = data.message;
          if (data.success === false) {
            this.channelPort2 = null;
            reject(
              new WalletError(
                this.getWalletErrorMessage(data, "EIP-712 签名失败"),
              ),
            );
            return;
          }
          if (!messageData) {
            console.warn("signEIP712Message error", message);
            this.channelPort2 = null;
            reject(new WalletError("signEIP712Message messageData is null"));
            return;
          }
          this.channelPort2 = null;
          resolve(messageData);
        })
        .catch((error) => {
          console.warn("signEIP712Message error", error);
          this.channelPort2 = null;
          reject(error);
        });
      //   }
      // });
    });
  }

  private async listenFromWallet(event: MessageEvent): Promise<void> {
    // if (event.origin !== "todo来源") return; // 可选：对源进行验证
    try {
      const message = event.data;
      if (!message?.type) {
        //非钱包插件
        return;
      }
      if (message.type === "wechatQrProcessing") {
        const frame = document.getElementById(this.walletIframeId) as HTMLIFrameElement | null;
        if (!this.openConnectPromise || this.openConnectOptions?.needQuickPassword !== false ||
            event.origin !== walletOrigin || !frame?.contentWindow || event.source !== frame.contentWindow ||
            message.appId !== this.context.appInfo.appId || typeof message.processing !== "boolean") return;
        const query = new URL(frame.src).searchParams;
        if (query.has("wechatReturning") || query.get("appId") !== message.appId) return;
        // 保留原 iframe 和 MessagePort，需绑定、补输密码或重试时恢复显示。
        frame.style.display = message.processing ? "none" : "block";
        return;
      }
      if (message.type === "wechatInteractionRequired") {
        const frame = document.getElementById(this.walletIframeId) as HTMLIFrameElement | null;
        if (!frame || !this.openConnectPromise || event.origin !== walletOrigin ||
            event.source !== frame.contentWindow || message.appId !== this.context.appInfo.appId) return;
        const query = new URL(frame.src).searchParams;
        if (query.get("wechatCallback") === "1" && query.get("state") === message.state) {
          frame.style.display = "block";
        }
        return;
      }
      if (message.type === "walletWechatDiagnostic" && message.event === "回调处理失败") {
        const iframe = document.getElementById(this.walletIframeId) as HTMLIFrameElement | null;
        if (event.origin === walletOrigin && iframe && event.source === iframe.contentWindow) {
          console.error("[wechat] 钱包授权回调失败", { code: message.details?.errorCode });
        }
        return;
      }
      if (message.type === "wechatOAuthRedirect") {
        const iframe = document.getElementById(this.walletIframeId) as HTMLIFrameElement | null;
        if (event.origin !== walletOrigin || !iframe || event.source !== iframe.contentWindow) return;
        const appMatches = message.data?.appId === this.context.appInfo.appId;
        if (!this.openConnectPromise || !this.openConnectOptions || !appMatches || !event.ports[0]) {
          return;
        }
        const port = event.ports[0];
        let prepared = false;
        try {
          if (this.wechatRedirect.hasDeparted()) throw new Error("微信授权正在跳转，请稍候");
          // 旧钱包传入已由服务端签发的 state，新钱包只请求 SDK 发起授权。
          const bridge = message.data.browserState === true
            ? this.wechatRedirect.beginFromDapp(wechatOfficialAppId, this.openConnectOptions)
            : this.wechatRedirect.begin(
                message.data.authorizationUrl, message.data.authorizationId, this.openConnectOptions,
              );
          prepared = true;
          // The DApp navigates itself; a cross-origin iframe cannot reliably navigate top.
          console.info("[wechat] dapp.redirect_to_wallet", { origin: bridge.origin, path: bridge.pathname });
          window.location.assign(bridge.href);
          port.postMessage({ success: true });
        } catch (reason) {
          if (prepared) this.wechatRedirect.cancelDeparture();
          port.postMessage({ success: false, message: reason instanceof Error ? reason.message : "微信授权跳转失败" });
        } finally {
          port.close();
        }
        return;
      }
      if (message.type === "walletLoaded") {
        //钱包加载完成
        if (event.origin !== walletOrigin) {
          return;
        }
        const target = this.walletWindow || (document.getElementById(this.walletIframeId) as HTMLIFrameElement | null)?.contentWindow;
        if (!target || event.source !== target) return;
        // 老版本钱包没有按需显示的能力，回退到原登录页。
        if (!message.data?.wechatCallback && !this.walletWindow) {
          const frame = document.getElementById(this.walletIframeId) as HTMLIFrameElement | null;
          if (frame?.src && new URL(frame.src).searchParams.get("wechatCallback") === "1") {
            frame.style.display = "block";
          }
        }
        if (this.walletChannelSetup) {
          await this.walletChannelSetup;
          return;
        }
        const setup = this.attachWalletChannel(target);
        this.walletChannelSetup = setup;
        try { await setup; } finally {
          if (this.walletChannelSetup === setup) this.walletChannelSetup = null;
        }
      }
    } catch (error) {
      console.warn("message error", error);
    }
  }

  private async attachWalletChannel(target: Window): Promise<void> {
    // 微信回跳会销毁旧 MessagePort，重新建立到中转页的通道。
    if (!this.channelPort2 && this.openConnectPromise) {
      await this.initCommChannel();
    }
    if (this.channelPort2) {
      const port = this.channelPort2;
      this.channelPort2 = null;
      try {
        target.postMessage({ type: "channelPort2", origin: appOrigin }, walletOrigin, [port]);
      } catch (error) {
        port.close();
        throw error;
      }
    }
  }

  private async initCommChannel(): Promise<void> {
    if (!this.iframeLoaded || !document.getElementById(this.iframeId)) {
      const initialized = await this.init(false);
      if (!initialized) {
        throw new WalletError("钱包初始化页面加载失败，请检查网络后重试");
      }
    }
    const iframe = document.getElementById(this.iframeId) as HTMLIFrameElement;
    // port1转移给iframe
    if (iframe) {
      const message = {
        code: "0",
        type: "channelPort1",
      };
      try {
        const messageChannel = new MessageChannel();
        iframe.contentWindow?.postMessage(message, walletOrigin, [
          messageChannel.port1,
        ]);
        this.channelPort2 = messageChannel.port2;
      } catch (error) {
        console.warn("initCommChannel error", error);
        this.reportWalletFailure("钱包初始化超时，请检查网络后重试");
        throw error;
      }
    } else {
      const error = new WalletError("钱包初始化失败，请重新打开登录页面");
      console.warn(error.message);
      this.reportWalletFailure(error.message);
      throw error;
    }
  }

  private async openWalletWindowAndInitChannel(): Promise<void> {
    this.walletWindow = window.open(this.getWalletPageUrl(), walletWindowName);
    if (!this.walletWindow) {
      const error = new WalletError("钱包窗口被浏览器拦截，请允许弹窗后重试");
      this.reportWalletFailure(error.message);
      throw error;
    }
    const loaded = await this.waitForWalletLoaded(this.walletWindow, timeout);
    if (!loaded) {
      throw new WalletError("钱包页面加载超时，请检查网络后重试");
    }
    const messageChannel = new MessageChannel();
    this.walletWindow.postMessage(
      { type: "channelPort2", origin: appOrigin },
      walletOrigin,
      [messageChannel.port2],
    );
    this.channelPort2 = messageChannel.port1;
  }
  // 钱包域只保存密文，随机密钥按钱包和应用隔离在 DApp 域。
  // 仅通过隐藏 iframe 的 MessageChannel 传递，不能放入授权 URL 或可见钱包的连接参数。
  private loginStorageKey(message: SendMessage<any>): Uint8Array | undefined {
    const { type, data } = message;
    const save = type === "connect" ? data?.rememberLogin : type === "setRememberLogin" ? data?.enabled : undefined;
    const read = type === "getLoginInfo" && data?.rememberLogin === true;
    if (!read && save === undefined && type !== "exit") return;
    const name = "dc_login_key_" + JSON.stringify([walletOrigin, this.context.appInfo.appId]);
    try {
      if (save === false || type === "exit") {
        localStorage.removeItem(name);
        return;
      }
      const stored = localStorage.getItem(name);
      if (stored && /^[a-f0-9]{64}$/.test(stored)) {
        return Uint8Array.from(stored.match(/../g)!, pair => parseInt(pair, 16));
      }
      if (read) return;
      const key = crypto.getRandomValues(new Uint8Array(32));
      localStorage.setItem(name, Array.from(key, byte => byte.toString(16).padStart(2, "0")).join(""));
      return key;
    } catch {
      // DApp 存储受限时由钱包使用原有的 IndexedDB。
      return;
    }
  }

  // 利用messageChannel通信
  private async sendMessageToIframe(
    message: SendMessage<any>,
    timeout: number,
    removeFlag: boolean = true,
    preferWalletWindow: boolean = false,
  ): Promise<MessageEvent | null> {
    const iframe = document.getElementById(this.iframeId) as HTMLIFrameElement;
    const target = preferWalletWindow
      ? this.walletWindow || iframe?.contentWindow
      : iframe?.contentWindow || this.walletWindow;
    // port2转移给iframe
    if (target) {
      const messageChannel = new MessageChannel();
      // 等待钱包iframe返回,并关闭channel,超时时间timeout
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          messageChannel.port1.close();
          if (isIframeOpen() && removeFlag) {
            // 微信窗口
            this.removeWalletIframe();
          }
          const error = new WalletError("钱包通信超时，请检查网络后重试");
          this.reportWalletFailure(error.message);
          reject(error);
        }, timeout);
        messageChannel.port1.onmessage = (event) => {
          clearTimeout(timer);
          messageChannel.port1.close();
          if (
            event.data &&
            event.data.type !== "initConfigResponse" &&
            isIframeOpen() &&
            removeFlag
          ) {
            this.removeWalletIframe();
          }
          resolve(event);
        };
        try {
          const storageKey = target === iframe?.contentWindow ? this.loginStorageKey(message) : undefined;
          const request = storageKey ? { ...message, data: { ...message.data, storageKey } } : message;
          target.postMessage(request, walletOrigin, [messageChannel.port2]);
        } catch (error) {
          console.warn("sendMessageToIframe postMessage error", error);
          clearTimeout(timer);
          messageChannel.port1.close();
          if (isIframeOpen() && removeFlag) {
            // 微信窗口
            this.removeWalletIframe();
          }
          this.reportWalletFailure("钱包通信失败，请检查网络后重试");
          reject(error);
        }
      });
    } else {
      console.log("iframe不存在");
      return null;
    }
  }

  private reportWalletFailure(message: string): void {
    if (typeof window === "undefined" || typeof CustomEvent !== "function") {
      return;
    }
    window.dispatchEvent(
      new CustomEvent("dcwallet:error", { detail: { message } }),
    );
  }

  private getWalletErrorMessage(data: any, fallback: string): string {
    if (typeof data?.message === "string" && data.message) {
      return data.message;
    }
    if (typeof data?.error === "string" && data.error) {
      return data.error;
    }
    return fallback;
  }
}
