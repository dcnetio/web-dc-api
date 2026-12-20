// modules/auth-module.ts
// 认证功能模块

import { DCModule, CoreModuleName } from "../common/module-system";
import { AccountManager } from "../implements/account/manager";
import { CommonClient } from "../common/commonclient";
import { Client } from "../common/dcapi";
import { createLogger } from "../util/logger";
import { getPeerIdString, isBase32, sleep } from "../util/utils";
import { Ed25519PrivKey, Ed25519PubKey } from "../common/dc-key/ed25519";
import { Errors } from "../common/error";
import { loginAccountInfo, loginWalletAddress, walletAddress } from "../common/wallet-address";
import {
  dc_protocol,
  isIframeOpen,
  OffChainOpTimes,
  OffChainOpTimesLimit,
  OffChainSpaceLimit,
} from "../common/define";
import { Multiaddr } from "@multiformats/multiaddr";
import { WalletManager } from "../implements/wallet/manager";
import {
  Account,
  AccountInfo,
  WalletLoginOptions,
  DCConnectInfo,
  EIP712SignReqMessage,
  NFTBindStatus,
  SignReqMessage,
  SignResponseMessage,
  User,
} from "../common/types/types";
import { IAuthOperations } from "../interfaces/auth-interface";
import { DCContext } from "../interfaces/DCContext";
import { CommentManager } from "../implements/comment/manager";
import { ChainError, Errors as ChainErrors } from "../common/chain";
import { KeyManager } from "../common/dc-key/keyManager";
import { getData, store_account, updateData } from "../indexDB/db";
import { assertStorageLoginAllowed, getStorageSubscriptionStatus } from "../common/storage-subscription";

const logger = createLogger("AuthModule");

/**
 * 认证模块
 * 处理用户登录、Token管理等功能
 */
export class AuthModule implements DCModule, IAuthOperations {
  readonly moduleName = CoreModuleName.AUTH;
  private context!: DCContext;
  private initialized: boolean = false;
  private tokenTask: symbol | null = null;
  private unavailableConnections = new Set<DCConnectInfo>();
  private walletManager!: WalletManager;
  private loginGeneration = 0;
  private undoTemporaryIdentity?: () => void;
  private manualLogin?: { account: Account; result: Promise<Account> };
  private wechatStartup?: {
    appId: string;
    result: Promise<[Account | null, Error | null]>;
  };
  private loginInfoRequest?: {
    appId: string;
    rememberLogin: boolean;
    requireEvmAddress: boolean;
    promise: Promise<Account>;
  };

  /**
   * 初始化认证模块
   * @param context DC上下文
   * @returns 是否初始化成功
   */
  async initialize(context: DCContext): Promise<boolean> {
    this.context = context;
    // 启动异步初始化任务，不等待其完成
    (async () => {
      try {
        logger.info("真正的认证模块初始化开始");
        const walletManager = new WalletManager(this.context);
        this.walletManager = walletManager;
        await walletManager.init();
        this.initialized = true;
        logger.info("真正的认证模块初始化完成");
      } catch (error) {
        logger.error("真正的认证模块初始化失败:", error);
        this.initialized = false;
      }
    })();
    // 立即返回
    return true;
  }

  /**
   * 关闭认证模块
   */
  async shutdown(): Promise<void> {
    this.loginGeneration++;
    this.undoTemporaryIdentity?.();
    this.manualLogin = undefined;
    this.loginInfoRequest = undefined;
    this.wechatStartup = undefined;
    // 停止Token维护任务
    this.stopTokenKeepValidTask();
    this.initialized = false;
  }

  // 退出或切换应用后，旧请求不能再提交登录结果。
  private loginGuard(): () => void {
    const generation = this.loginGeneration;
    const appId = this.context?.appInfo?.appId;
    return () => {
      if (generation !== this.loginGeneration || appId !== this.context?.appInfo?.appId) {
        throw new Error("登录状态已变更，请重新登录");
      }
    };
  }

  private withLoginPreference(options: WalletLoginOptions): WalletLoginOptions {
    const appId = this.context?.appInfo?.appId;
    if (appId && options.rememberLogin === undefined) {
      try {
        if (localStorage.getItem(`dc_auto_login_pref_${appId}`) === "0") {
          return { ...options, rememberLogin: false };
        }
      } catch { /* 禁用存储时沿用调用参数。 */ }
    }
    return options;
  }

  private prepareWalletLogin(account: Account, options: WalletLoginOptions): void {
    const address = loginWalletAddress(account);
    if (options.requireEvmAddress && !address) throw Errors.INVALID_WALLET_ADDRESS;
    account.accountInfo = loginAccountInfo(account, address);
    if (!account.nftAccount && account.accountInfo) account.nftAccount = account.accountInfo.nftAccount;
    // 兼容未返回 ethAccount 的旧钱包。
    if (address || typeof account.ethAccount === "string") account.ethAccount = address;
  }

  /**
   * 账户登录
   * @returns 是否登录成功
   */
  async accountLoginWithWalletCall(
    accountInfo: AccountInfo = {} as AccountInfo,
    options: WalletLoginOptions = {},
  ): Promise<Account> {
    const checkLogin = this.loginGuard();
    await this.assertInitialized();
    checkLogin();
    if (!this.context.connectedDc?.client) throw new Error("dcClient is null");
    options = this.withLoginPreference(options);
    const account = await this.walletManager.openConnect(accountInfo, options);
    checkLogin();
    // 同一个钱包弹窗的重复调用共享登录结果，避免相互取消和重复获取令牌。
    if (this.manualLogin?.account === account) return this.manualLogin.result;
    const result = this.completeWalletLogin(account, options, checkLogin);
    this.manualLogin = { account, result };
    try {
      return await result;
    } finally {
      if (this.manualLogin?.result === result) this.manualLogin = undefined;
    }
  }

  // 旧版 DApp 在 dc.init() 返回后根据此标记决定是否调用 getLoginInfo()。
  // 只同步会话标记，自动登录偏好仍由 DApp 管理。
  private setLoginSessionMarker(enabled: boolean): void {
    const appId = this.context.appInfo?.appId;
    if (!appId) return;
    const key = `dc_auto_login_session_${appId}`;
    try {
      if (enabled) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch {
      // 禁用本地存储时仍允许当前页面登录。
    }
  }

  // 取令牌前必须安装本次签名身份。失败或被新登录替代时，整体恢复原会话。
  private beginLogin(checkSession = this.loginGuard()) {
    checkSession();
    this.undoTemporaryIdentity?.();
    const dc = this.context;
    let restore: (() => void) | undefined;
    const undo = () => {
      if (this.undoTemporaryIdentity !== undo) return;
      this.undoTemporaryIdentity = undefined;
      restore?.();
    };
    this.undoTemporaryIdentity = undo;
    const check = () => {
      checkSession();
      if (this.undoTemporaryIdentity !== undo) throw new Error("登录状态已变更，请重新登录");
    };
    const install = (
      account: Account, key: Ed25519PubKey, secret: Ed25519PrivKey | null = null,
      parent?: Ed25519PubKey, backup: DCConnectInfo = {},
    ) => {
      check();
      const { publicKey, privateKey, parentPublicKey, ethAddress, userInfo, accountInfo, dbThreadId, AccountBackupDc } = dc;
      const sameAccount = userInfo?.account === account.account && userInfo?.nftAccount === account.nftAccount;
      restore = () => {
        if (dc.publicKey !== key) return;
        // 主节点可能已签发新令牌，备用节点随后失败。旧身份不能继续使用新令牌。
        if (!sameAccount) void dc.connectedDc.client?.ClearToken?.();
        Object.assign(dc, { publicKey, privateKey, parentPublicKey, ethAddress, userInfo, accountInfo, dbThreadId, AccountBackupDc });
      };
      dc.publicKey = key;
      dc.privateKey = secret;
      dc.parentPublicKey = parent ?? (sameAccount ? parentPublicKey : undefined);
      dc.AccountBackupDc = backup;
      dc.ethAddress = account.ethAccount || "";
      dc.userInfo = null;
      dc.accountInfo = account.accountInfo ?? {} as AccountInfo;
      if (!sameAccount) dc.dbThreadId = "";
    };
    const commit = (account: Account) => {
      check();
      dc.userInfo = account;
      this.undoTemporaryIdentity = undefined;
    };
    return { check, install, commit, undo };
  }

  // 微信回跳和手动登录共用同一套账户、订阅和令牌处理。
  private async completeWalletLogin(account: Account, options: WalletLoginOptions, checkSession: () => void): Promise<Account> {
    const login = this.beginLogin(checkSession);
    try {
      this.prepareWalletLogin(account, options);
      const publicKey = new Ed25519PubKey(account.appAccount);
      const storageStatus = await this.checkStorageLogin(publicKey.toString());
      account.account = publicKey.string();
      login.install(account, publicKey);
      await this.getUserToken(account.account, undefined, login.check);
      login.check();
      await this.walletManager.confirmWalletLogin(account);
      login.check();
      if (storageStatus === "active") await this.checkSpaceAfterLoginSafely(publicKey.toString());
      login.check();
      if (storageStatus === "grace") {
        this.context.dbThreadId = "";
        void this.renewStoragePlan();
      }
      this.startDcPeerTokenKeepValidTask();
      const hasAccount = !!(account.nftAccount || account.accountInfo?.nftAccount);
      this.setLoginSessionMarker(hasAccount && options.rememberLogin !== false && account.loginRemembered !== false);
      login.commit(account);
      return account;
    } catch (error) {
      login.check();
      login.undo();
      if (account.loginRemembered) {
        await this.walletManager.rollbackWalletLogin(account).catch(() => logger.warn("撤销本次钱包登录保存失败"));
      }
      throw error;
    } finally {
      login.undo();
    }
  }

  /** @internal 仅在初始化时继续当前应用已接收的微信授权。 */
  async resumeWechatLogin(): Promise<void> {
    if (this.wechatStartup || !this.walletManager?.hasWechatCallback()) return;
    const { appInfo } = this.context;
    const result = this.getLoginInfo();
    this.wechatStartup = { appId: appInfo.appId, result };
    await result;
  }

  // 兼容初始化后调用任一登录入口的 DApp，避免二次授权或读取其他缓存账号。
  private async consumeWechatLogin(options: WalletLoginOptions): Promise<[Account | null, Error | null]> {
    const startup = this.wechatStartup!;
    const [account, error] = await startup.result;
    if (this.wechatStartup === startup) this.wechatStartup = undefined;
    if (startup.appId !== this.context.appInfo.appId || (account && this.context.userInfo !== account)) {
      return [null, new Error("登录状态已变更，请重新登录")];
    }
    if (options.rememberLogin === false && account) this.setLoginSessionMarker(false);
    if (options.rememberLogin === false && account?.loginRemembered) {
      try {
        await this.setRememberLogin(false);
        account.loginRemembered = false;
      } catch (reason) {
        return [null, reason instanceof Error ? reason : new Error(String(reason))];
      }
    }
    // 初始化时可能尚未指定地址要求，复用结果时遵守本次调用的要求。
    if (account && options.requireEvmAddress && !loginWalletAddress(account)) {
      return [null, Errors.INVALID_WALLET_ADDRESS];
    }
    return [account, error];
  }

  private async restoreWalletLogin(options: WalletLoginOptions): Promise<Account> {
    const checkLogin = this.loginGuard();
    await this.assertInitialized();
    checkLogin();
    if (!this.context.connectedDc?.client) throw new Error("dcClient is null");
    // 旧钱包可能不返回 loginRemembered，回跳时仍需遵守授权前的选择。
    if (this.walletManager.hasWechatCallback()) options = this.walletManager.resolveLoginOptions(options);
    const account = await this.walletManager.getLoginInfo(options);
    await this.completeWalletLogin(account, options, checkLogin);
    checkLogin();
    return account;
  }

  async getLoginInfo(options: WalletLoginOptions = {}): Promise<[Account | null, Error | null]> {
    options = this.withLoginPreference(options);
    if (this.wechatStartup) return this.consumeWechatLogin(options);
    // 回调只能消费一次。并发的启动请求共享整个登录流程，包括失败结果。
    const appId = this.context?.appInfo?.appId;
    const rememberLogin = options.rememberLogin !== false;
    const requireEvmAddress = !!options.requireEvmAddress;
    const pending = this.loginInfoRequest;
    if (pending && (pending.appId !== appId || pending.rememberLogin !== rememberLogin ||
        pending.requireEvmAddress !== requireEvmAddress)) {
      return [null, new Error("已有其他登录请求正在进行，请等待完成后重试")];
    }
    const request = pending ?? {
      appId, rememberLogin, requireEvmAddress, promise: this.restoreWalletLogin({ ...options }),
    };
    this.loginInfoRequest = request;
    try {
      return [await request.promise, null];
    } catch (error) {
      return [null, error instanceof Error ? error : new Error(String(error))];
    } finally {
      if (this.loginInfoRequest === request) this.loginInfoRequest = undefined;
    }
  }

  async getToken(publicKeyBase32: string): Promise<[boolean, Error | null]> {
    try {
      await this.getUserToken(publicKeyBase32);
      return [true, null];
    } catch (error: any) {
      return [false, error];
    }
  }

  private async getUserToken(
    publicKeyBase32: string,
    signCallback?: (payload: Uint8Array) => Promise<Uint8Array>,
    checkLogin = this.loginGuard(),
  ): Promise<void> {
    if (!this.context.connectedDc?.client) {
      throw new Error("dcClient is null");
    }

    const sign = async (payload: Uint8Array) => {
      checkLogin();
      const signature = await (signCallback ? signCallback(payload) : this.signWith(payload));
      checkLogin();
      return signature;
    };
    const token = await this.context.connectedDc?.client.GetToken(
      this.context.appInfo.appId || "",
      publicKeyBase32,
      sign,
    );

    checkLogin();
    if (!token) {
      throw new Error("GetToken error");
    }
    // 存在token， 获取用户备用节点
    await this.getAccountBackupDc();
    checkLogin();
    if (this.context.AccountBackupDc?.client) {
      //备份节点存在,获取备份节点连接的token
      // 获取账号备用节点token
      await this.context.AccountBackupDc?.client.GetToken(
        this.context.appInfo.appId || "",
        publicKeyBase32,
        sign,
      );
      checkLogin();
    }
  }

  private async checkStorageLogin(publicKeyHex: string) {
    // This check must stay outside best-effort resource maintenance: a failed
    // chain query must not bypass the data-retention deadline.
    const user = await this.context.dcChain.getUserInfoWithAccount(`0x${publicKeyHex}`);
    const height = await this.context.dcChain.getBlockHeight();
    const status = getStorageSubscriptionStatus(user.expireNumber, height);
    assertStorageLoginAllowed(status);
    return status;
  }

  private async checkSpaceAfterLoginSafely(publicKeyHex: string): Promise<void> {
    // 资源维护失败不影响身份验证结果，用户仍需进入钱包续费。
    try {
      await this.checkSpaceAfterLogin(publicKeyHex);
    } catch (error) {
      logger.warn("登录后链下资源检查或补充失败:", error);
    }
  }

  private async checkSpaceAfterLogin(publicKeyHex: string): Promise<void> {
    // 给用户添加用户评论空间
    const [userInfo, err] = await this.getUserInfoWithAccount(
      "0x" + publicKeyHex,
    );
    if (err) {
      throw err;
    }
    if (userInfo == null) {
      throw Errors.USER_NOT_BIND_TO_PEER;
    }
    //获取用户已经使用的评论空间和操作次数
    const commentManager = new CommentManager(this.context);
    const [offchainUsedInfo, resErr] =
      await commentManager.getUserOffChainUsedInfo();
    if (resErr) {
      // 新用户可能还没有备用节点（AccountBackupDc 未建立），此时无法获取链下使用信息
      // 不应阻止登录，因为新用户还没有链下评论使用量，无需检查空间
      logger.warn("获取用户链下评论使用信息失败，跳过空间检查:", resErr);
      return;
    }
    const leftSpace = offchainUsedInfo
      ? userInfo.offchainSpace - Number(offchainUsedInfo.usedspace)
      : userInfo.offchainSpace;
    const leftOptimes = offchainUsedInfo
      ? userInfo.offchainOptimes - Number(offchainUsedInfo.usedtimes)
      : userInfo.offchainOptimes;
    logger.info(
      `用户线下评论空间剩余: ${leftSpace} / ${userInfo.offchainSpace}, 线下操作次数剩余: ${leftOptimes} / ${userInfo.offchainOptimes}`,
    );
    if (leftSpace < OffChainSpaceLimit || leftOptimes < OffChainOpTimesLimit) {
      if (leftSpace < OffChainSpaceLimit) {
        const [addOffChainBool, addOffChainError] =
          await commentManager.addUserOffChainSpace();
        if (addOffChainError || !addOffChainBool) {
          throw addOffChainError || new Error("addUserOffChainSpace error");
        }
      }
      if (leftOptimes < OffChainOpTimesLimit) {
        const [addOffChainOpTimesBool, addOffChainOpTimesError] =
          await commentManager.addUserOffChainOpTimes(OffChainOpTimes);
        if (addOffChainOpTimesError || !addOffChainOpTimesBool) {
          throw (
            addOffChainOpTimesError || new Error("addUserOffChainSpace error")
          );
        }
      }
    }
  }

  /**
   * 账户登录(钱包登录)不抛出异常
   * @returns [账户信息, 错误信息]
   */
  async accountLoginWithWallet(options: WalletLoginOptions = {}): Promise<[Account | null, Error | null]> {
    const requestedOptions = this.withLoginPreference({ ...options });
    if (this.wechatStartup) return this.consumeWechatLogin(requestedOptions);
    const checkLogin = this.loginGuard();
    try {
      await this.assertInitialized();
      checkLogin();
      const loginOptions = this.walletManager.resolveLoginOptions(requestedOptions);
      let nAccountInfo = null;
      // 钱包可按上次登录方式提示解锁，但不能因此重新开启调用方关闭的账号缓存。
      const useSavedAccount = requestedOptions.needQuickPassword !== false &&
        loginOptions.needQuickPassword !== false && loginOptions.rememberLogin !== false;
      if (useSavedAccount && isIframeOpen()) {
        const currentAccount = await getData(store_account, "currentAccount");
        checkLogin();
        nAccountInfo =
          currentAccount && currentAccount.value
            ? currentAccount.value
            : undefined;
      }
      const account = await this.accountLoginWithWalletCall(nAccountInfo, loginOptions);
      checkLogin();
      // 用户可能在密码页切换到手机或微信，不把应用公钥保存为密码账号。
      if (useSavedAccount && account.loginMethod === "password" && account.accountInfo?.nftAccount) {
        updateData(store_account, {
          key: "currentAccount",
          value: account.accountInfo,
        });
      }
      return [account, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  async setRememberLogin(enabled: boolean): Promise<void> {
    const checkLogin = this.loginGuard();
    await this.assertInitialized();
    checkLogin();
    await this.walletManager.setRememberLogin(enabled);
    checkLogin();
    this.setLoginSessionMarker(enabled);
  }

  async exitLogin(): Promise<void> {
    this.loginGeneration++;
    this.undoTemporaryIdentity = undefined;
    this.manualLogin = undefined;
    this.loginInfoRequest = undefined;
    this.wechatStartup = undefined;
    this.stopTokenKeepValidTask();
    this.setLoginSessionMarker(false);
    // 直接调用 auth.exitLogin() 也应清除和本次身份绑定的资料。
    this.context.userInfo = null;
    this.context.accountInfo = {} as AccountInfo;
    this.context.parentPublicKey = undefined;
    this.context.ethAddress = "";
    this.context.dbThreadId = "";
    void this.context.connectedDc.client?.ClearToken?.();
    void this.context.AccountBackupDc.client?.ClearToken?.();
    this.context.AccountBackupDc = {};
    await this.walletManager.exitLogin();
  }

  /**
   * 续订存储套餐
   * 打开钱包页面进行存储套餐购买，购买完成后返回结果
   * @returns [是否成功, 错误信息]
   */
  async renewStoragePlan(): Promise<[boolean, Error | null]> {
    try {
      this.assertInitialized();
      const result = await this.walletManager.openStoragePurchase();
      return [result, null];
    } catch (error) {
      return [false, error instanceof Error ? error : new Error(String(error))];
    }
  }

  /**
   * 账户登录(钱包登录)不抛出异常
   * @param nftAccount NFT账户
   * @param password 密码
   * @param safecode 安全码
   * @returns [是否登录成功, 错误信息]
   */
  async accountLogin(
    nftAccount: string,
    password: string,
    safecode: string,
    options: { skipStorageCheck?: boolean } = {},
  ): Promise<[string, Error | null]> {
    const login = this.beginLogin();
    try {
      await this.assertInitialized();
      login.check();
      if (!this.context.connectedDc?.client) throw new Error("dcClient is null");
      const appId = this.context.appInfo?.appId || "";
      const walletAccount = await this.context.dcChain.getUserWalletAccount(nftAccount);
      login.check();
      if (!walletAccount) throw new Error("getUserWalletAccount error");
      const userPubkey = Ed25519PubKey.edPubkeyFromStr(walletAccount);
      const client = await this.context.dcutil.connectToUserDcPeer(userPubkey.raw);
      login.check();
      if (!client) throw new Error("connect to user dc peer failed");
      const mnemonic = await new CommonClient(client).accountLogin(nftAccount, password, safecode);
      login.check();
      if (!mnemonic) throw new Error("accountLogin failed");

      const storageStatus = options.skipStorageCheck
        ? undefined
        : await this.checkStorageLogin(userPubkey.toString());
      login.check();
      if (appId) {
        const [registered, error] = await new AccountManager(this.context).generateAppAccount(appId, mnemonic);
        login.check();
        if (registered === null) throw error || new Error("generateAppAccount error");
      }

      const keys = new KeyManager();
      const privateKey = await keys.getEd25519KeyFromMnemonic(mnemonic, appId);
      const publicKey = privateKey.publicKey;
      const parent = appId ? (await keys.getEd25519KeyFromMnemonic(mnemonic, "")).publicKey : publicKey;
      const account: Account = {
        loginMethod: "password", nftAccount, appAccount: publicKey.raw, account: publicKey.string(),
        // 钱包随后提供本次登录的 EVM 地址，绝不能沿用前一个账号的地址。
        ethAccount: "", chainId: "", chainName: "",
      };
      login.install(account, publicKey, privateKey, parent, { nodeAddr: client.peerAddr, client });
      if (options.skipStorageCheck || storageStatus === "grace") this.context.dbThreadId = "";
      // 密码登录的应用私钥仅驻留当前运行时，令牌续期继续使用本地签名。
      await this.getUserToken(account.account, async payload => privateKey.sign(payload), login.check);
      login.check();
      if (storageStatus === "active") await this.checkSpaceAfterLoginSafely(publicKey.toString());
      login.check();
      this.startDcPeerTokenKeepValidTask();
      login.commit(account);
      return [mnemonic, null];
    } catch (error) {
      return ["", error as Error];
    } finally {
      login.undo();
    }
  }

  /**
   * NFT账号密码修改
   * @param account NFT账号
   * @param password 密码
   * @param seccode 安全码
   * @param mnemonic 助记词 (可选，如果是主账号登录则需要)
   */
  async nftAccountPasswordModify(
    account: string,
    password: string,
    seccode: string,
    mnemonic?: string,
  ): Promise<[boolean | null, Error | null]> {
    try {
      this.assertInitialized();
      const accountManager = new AccountManager(this.context);

      // 判断是否是主账号
      // Go logic: if dc.Mnemonic != "" && dc.ParentPrivkey != nil { isParent = true }
      // In TS, we check if mnemonic is provided.
      const isParent = !!mnemonic;

      const error = await accountManager.nftAccountPasswordModify(
        account,
        password,
        seccode,
        isParent,
        mnemonic,
      );
      if (error) {
        return [null, error];
      }
      return [true, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  async signWith(payload: Uint8Array): Promise<Uint8Array> {
    if (!this.walletManager) {
      throw new Error("walletManager is null");
    } else {
      if (this.context.privateKey) {
        return this.context.privateKey?.sign(payload) as Uint8Array;
      }
      // 钱包
      return await this.walletManager.sign(payload);
    }
  }

  async sign(payload: Uint8Array): Promise<[Uint8Array | null, Error | null]> {
    try {
      const signature = await this.signWith(payload);
      return [signature, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  async decrypt(
    payload: Uint8Array,
  ): Promise<[Uint8Array | null, Error | null]> {
    try {
      const plain = await this.decryptWith(payload);
      return [plain, null];
    } catch (error) {
      return [null, error as Error];
    }
  }
  async decryptWith(payload: Uint8Array): Promise<Uint8Array> {
    if (!this.walletManager) {
      throw new Error("walletManager is null");
    } else {
      if (this.context.privateKey) {
        return this.context.privateKey?.decrypt(payload);
      }
      // 登录过
      return await this.walletManager.decrypt(payload);
    }
  }

  async signMessageWithWallet(
    data: SignReqMessage,
  ): Promise<[SignResponseMessage | null, Error | null]> {
    if (!this.walletManager) {
      throw new Error("walletManager is null");
    } else {
      try {
        const response = await this.walletManager.signMessage(data);
        return [response, null];
      } catch (error) {
        return [null, error as Error];
      }
    }
  }

  async signRawDigestWithWallet(
    digest: string,
  ): Promise<[SignResponseMessage | null, Error | null]> {
    const addresses = [
      this.context.ethAddress,
      this.context.userInfo?.ethAccount,
      this.context.accountInfo?.account,
    ];
    const ethAccount = addresses.find((address) =>
      /^0x[0-9a-fA-F]{40}$/.test(address || ""),
    );
    if (!this.walletManager || !ethAccount) {
      return [null, new Error("请重新登录后使用主账户支付存储套餐")];
    }
    this.context.ethAddress = ethAccount;
    try {
      const response = await this.walletManager.signRawDigest({
        type: "signRawDigest",
        origin: window.location.origin,
        data: {
          appUrl: window.location.href,
          ethAccount,
          digest,
        },
      });
      return [response, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  async getEvmAccountFromWallet(): Promise<[string | null, Error | null]> {
    if (!this.walletManager) {
      return [null, new Error("钱包认证模块不可用")];
    }
    try {
      const checkLogin = this.loginGuard();
      const { publicKey, userInfo, ethAddress } = this.context;
      // 钱包的本地选择可能是另一名用户的密码账号，不能补作微信或短信的默认地址。
      if ((userInfo?.loginMethod === "phone" || userInfo?.loginMethod === "wechat") &&
          !walletAddress(userInfo.ethAccount)) throw Errors.INVALID_WALLET_ADDRESS;
      const ethAccount = walletAddress(await this.walletManager.getEvmAccount());
      checkLogin();
      if (publicKey !== this.context.publicKey || userInfo !== this.context.userInfo ||
          ethAddress !== this.context.ethAddress) throw new Error("登录状态已变更，请重新登录");
      const current = walletAddress(userInfo?.ethAccount) || walletAddress(ethAddress);
      if (!ethAccount || (current && current.toLowerCase() !== ethAccount.toLowerCase())) {
        throw Errors.INVALID_WALLET_ADDRESS;
      }
      this.context.ethAddress = ethAccount;
      return [ethAccount, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  async signEIP712MessageWithWallet(
    data: EIP712SignReqMessage,
  ): Promise<[SignResponseMessage | null, Error | null]> {
    if (!this.walletManager) {
      throw new Error("walletManager is null");
    } else {
      try {
        const response = await this.walletManager.signEIP712Message(data);
        return [response, null];
      } catch (error) {
        return [null, error as Error];
      }
    }
  }
  /**
   * 将私钥绑定NFT账号(NFT账号+密码+安全码)
   * @param account NFT账号
   * @param password 密码
   * @param seccode 安全码
   * @returns [状态码, 错误信息]
   */
  async bindNFTAccount(
    account: string,
    password: string,
    seccode: string,
    mnemonic: string,
  ): Promise<[NFTBindStatus | null, Error | null]> {
    try {
      this.assertInitialized();

      if (!this.context.connectedDc?.client) {
        throw new Error("dcClient is null");
      }

      const accountManager = new AccountManager(this.context);
      const res = await accountManager.bindNFTAccount(
        account,
        password,
        seccode,
        true, // isParent defaults to true for this public API which requires mnemonic
        mnemonic,
      );
      return [res[0], null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  async bindNFTAccountForVAccount(
    account: string,
    password: string,
    seccode: string,
    vaccount: string,
  ): Promise<[NFTBindStatus | null, Error | null]> {
    try {
      this.assertInitialized();
      const accountManager = new AccountManager(this.context);
      return await accountManager.bindNFTAccount(
        account,
        password,
        seccode,
        false,
        undefined,
        vaccount,
      );
    } catch (error) {
      return [null, error as Error];
    }
  }

  /**
   * 创建子账号，只有带有助记词的用户才能创建子账号
   * 子账号创建后，用助记词登陆子账号App，与调用登陆了主账号的App进行授权登陆，是同一个用户
   *
   * @param appId 应用ID
   * @returns [私钥字符串, 错误]
   */
  async generateAppAccount(
    appId: string,
    mnemonic: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<[string | null, Error | null]> {
    try {
      this.assertInitialized();
      const accountManager = new AccountManager(this.context);
      const [pubKeyStr, err] = await accountManager.generateAppAccount(
        appId,
        mnemonic,
        options,
      );
      if (err !== null) {
        return [null, err];
      }
      return [pubKeyStr, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  /**
   * 检查NFT账号是否成功绑定到用户的公钥
   * @param nftAccount NFT账号
   * @param pubKeyStr 公钥字符串
   * @returns 是否成功绑定
   */
  async isNftAccountBindSuccess(
    nftAccount: string,
    pubKeyStr: string,
  ): Promise<[boolean | null, Error | null]> {
    try {
      this.assertInitialized();
      const accountManager = new AccountManager(this.context);
      const res = await accountManager.isNftAccountBindSuccess(
        nftAccount,
        pubKeyStr,
      );
      return [res, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  /**
   * 检查NFT账号是否已经被绑定
   * @param nftAccount NFT账号
   * @returns 是否被其他账号绑定
   */
  async isNftAccountBinded(
    nftAccount: string,
  ): Promise<[boolean | null, Error | null]> {
    try {
      this.assertInitialized();
      const accountManager = new AccountManager(this.context);
      const res = await accountManager.isNftAccountBinded(nftAccount);
      return [res, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  // 获取用户钱包信息，不抛出异常
  async getUserInfoWithAccount(
    account: string,
  ): Promise<[User | null, Error | null]> {
    try {
      this.assertInitialized();
      let reqAccount = account;
      if (isBase32(account)) {
        // base32格式转hex格式
        const pubKey = Ed25519PubKey.unmarshalString(account);
        reqAccount = pubKey.toString();
      }
      if (reqAccount.startsWith("0x") === false) {
        reqAccount = "0x" + reqAccount;
      }
      const res = await this.context.dcChain.getUserInfoWithAccount(reqAccount);
      return [res, null];
    } catch (error) {
      if (error instanceof ChainError) {
        if (
          error == ChainErrors.ErrUserInfoIsNull ||
          error == ChainErrors.ErrWalletAccountStorageIsNull ||
          error == ChainErrors.ErrWalletAccountStorageIsNull ||
          error == ChainErrors.ErrParentWalletAccountStorageIsNull
        ) {
          return [null, null];
        }
      }
      return [null, error as Error];
    }
  }

  /**
   * 获取用户备用节点
   */
  public async getAccountBackupDc(): Promise<void> {
    // 存在token， 获取用户备用节点
    const checkLogin = this.loginGuard();
    const backup = this.context.AccountBackupDc;
    const accountManager = new AccountManager(this.context);

    const reply = await accountManager.getAccountNodeAddr();
    checkLogin();
    if (backup === this.context.AccountBackupDc && reply && reply[0]) {
      const nodeAddr = reply[0];
      const client = await this.newDcClient(nodeAddr);
      checkLogin();
      if (backup !== this.context.AccountBackupDc) return;
      backup.nodeAddr = nodeAddr;
      backup.client = client;
    }
  }

  /**
   * 创建新的DC客户端
   * @param nodeAddr 节点地址
   * @returns DC客户端实例
   */
  private async newDcClient(nodeAddr: Multiaddr): Promise<Client | undefined> {
    if (!nodeAddr) {
      return;
    }

    const dcClient = new Client(
      this.context.dcNodeClient.libp2p,
      this.context.dcNodeClient.blockstore,
      nodeAddr,
      dc_protocol,
    );

    return dcClient;
  }

  private async getTokenForClient(client: Client): Promise<void> {
    if (!this.context.publicKey) {
      throw new Error("publicKey is null");
    }

    const token = await client.GetToken(
      this.context.appInfo.appId || "",
      this.context.publicKey.string(),
      this.context.sign,
    );
    if (!token) {
      throw new Error("GetToken failed");
    }
  }

  private notifyDcUnavailable(connectInfo: DCConnectInfo): void {
    if (
      this.unavailableConnections.has(connectInfo) ||
      typeof window === "undefined" ||
      typeof CustomEvent !== "function"
    ) {
      return;
    }
    this.unavailableConnections.add(connectInfo);
    window.dispatchEvent(
      new CustomEvent("dcdc:unavailable", {
        detail: { message: "服务节点维护中，暂时无法连接成功" },
      }),
    );
  }

  private async reconnectDcNode(connectInfo: DCConnectInfo): Promise<void> {
    const currentPeerId = getPeerIdString(connectInfo.nodeAddr);

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (!currentPeerId) {
          throw new Error("current peerId is null");
        }
        const currentNodeAddr =
          await this.context.dcutil?._getNodeAddr(currentPeerId);
        if (!currentNodeAddr) {
          throw new Error("current node address is null");
        }
        const currentClient = await this.newDcClient(currentNodeAddr);
        if (!currentClient) {
          throw new Error("create current node client failed");
        }
        await this.getTokenForClient(currentClient);
        connectInfo.nodeAddr = currentNodeAddr;
        connectInfo.client = currentClient;
        this.unavailableConnections.delete(connectInfo);
        logger.info(`DC节点重连成功, PEERID: ${currentPeerId}`);
        return;
      } catch (error: any) {
        logger.warn(
          `当前DC节点重连失败 (${attempt}/3), err: ${
            error?.message
          }, PEERID: ${currentPeerId || "unknown"}`,
        );
        if (attempt < 3) {
          await sleep(1000);
        }
      }
    }

    try {
      if (connectInfo === this.context.AccountBackupDc) {
        if (!this.context.publicKey) {
          throw new Error("publicKey is null");
        }
        logger.info("当前账号节点不可用，尝试切换到账号备用节点");
        const accountClients =
          await this.context.dcutil.connectToUserDcPeerCandidates(
            this.context.publicKey.raw,
            currentPeerId,
          );
        for (const accountClient of accountClients) {
          try {
            await this.getTokenForClient(accountClient);
            connectInfo.nodeAddr = accountClient.peerAddr;
            connectInfo.client = accountClient;
            this.unavailableConnections.delete(connectInfo);
            logger.info(
              `账号节点切换成功, PEERID: ${getPeerIdString(
                accountClient.peerAddr,
              )}`,
            );
            return;
          } catch (error: any) {
            logger.warn(`账号备用节点获取Token失败, err: ${error?.message}`);
          }
        }
        throw new Error("no account DC node available");
      }

      logger.info("当前DC节点不可用，尝试切换到备用DC节点");
      const fallbackNodeAddr =
        await this.context.dcutil?.getDefaultDcNodeAddr(currentPeerId);
      if (!fallbackNodeAddr) {
        throw new Error("no fallback DC node available");
      }
      const fallbackClient = await this.newDcClient(fallbackNodeAddr);
      if (!fallbackClient) {
        throw new Error("create fallback node client failed");
      }
      await this.getTokenForClient(fallbackClient);
      connectInfo.nodeAddr = fallbackNodeAddr;
      connectInfo.client = fallbackClient;
      this.unavailableConnections.delete(connectInfo);
      logger.info(
        `DC节点切换成功, PEERID: ${getPeerIdString(fallbackNodeAddr)}`,
      );
    } catch (error: any) {
      logger.error(`切换备用DC节点失败, err: ${error?.message}`);
      this.notifyDcUnavailable(connectInfo);
    }
  }

  /**
   * 开启定时验证 token 线程,不抛出异常
   */
  async startDcPeerTokenKeepValidTask(): Promise<[boolean, Error | null]> {
    try {
      this.assertInitialized();

      // 如果已经有定时任务在跑，直接返回
      if (this.tokenTask) {
        return [true, null];
      }
      const task = Symbol();
      this.tokenTask = task;

      // 60秒一次心跳维持连接
      const period = 60 * 1000;

      // 启动ticker
      logger.info("开始定时验证Token有效性任务");
      (async () => {
        while (this.tokenTask === task) {
          try {
            if (
              this.context.connectedDc.client ||
              this.context.connectedDc.nodeAddr
            ) {
              await this.getTokenWithDCConnectInfo(this.context.connectedDc);
            }
            if (
              this.context.AccountBackupDc.client ||
              this.context.AccountBackupDc.nodeAddr
            ) {
              await this.getTokenWithDCConnectInfo(
                this.context.AccountBackupDc,
              );
            }
          } catch (error) {
            logger.error("Token验证任务执行失败:", error);
          }
          await sleep(period);
        }
      })();
      return [true, null];
    } catch (error) {
      return [false, error as Error];
    }
  }

  /**
   * 停止token验证任务,不抛出异常
   */
  private stopTokenKeepValidTask(): void {
    this.tokenTask = null;
  }

  /**
   * 获取或刷新指定连接信息的Token
   * @param connectInfo 连接信息
   */
  private async getTokenWithDCConnectInfo(
    connectInfo: DCConnectInfo,
  ): Promise<void> {
    try {
      this.assertInitialized();
      // 判断 client 是否为空
      if (!connectInfo.client) {
        await this.reconnectDcNode(connectInfo);
        return;
      }

      // 判断 client 是否连接，不连接则需要连接
      if (
        !connectInfo.client?.p2pNode ||
        connectInfo.client?.p2pNode.status !== "started"
      ) {
        try {
          const nodeAddr = connectInfo.client?.peerAddr;
          if (!nodeAddr) {
            logger.error("nodeAddr is null");
            return;
          }
          logger.info("重新创建DC客户端");
          connectInfo.client = await this.newDcClient(nodeAddr);
        } catch (e) {
          logger.error("重新连接失败", e);
          await this.reconnectDcNode(connectInfo);
        }
      }
    } catch (error) {
      logger.error("连接检查失败", error);
      await this.reconnectDcNode(connectInfo);
    }

    // 判断 token 是否为空
    if (!connectInfo.client?.token) {
      try {
        // 直接获取token
        logger.info("获取新Token");
        const client = connectInfo.client;
        if (!client) {
          throw new Error("dcClient is null");
        }
        await this.getTokenForClient(client);
        return;
      } catch (error) {
        logger.error("获取token失败", error);
        await this.reconnectDcNode(connectInfo);
        return;
      }
    }

    // 调用 ValidToken
    try {
      logger.debug("验证Token有效性");
      await connectInfo.client?.ValidToken();
    } catch (err: any) {
      // 若 token 无效，需要刷新；否则重连
      if (err?.message && err.message.endsWith(Errors.INVALID_TOKEN.message)) {
        if (!this.context.publicKey) {
          return;
        }
        try {
          logger.info("刷新Token");
          const token = await connectInfo.client?.refreshToken(
            this.context.appInfo.appId || "",
            this.context.publicKey.string(),
            this.context.sign,
          );
          if (!token) {
            throw new Error("refreshToken failed");
          }
          this.unavailableConnections.delete(connectInfo);
        } catch (refreshError) {
          logger.error("刷新Token失败", refreshError);
          await this.reconnectDcNode(connectInfo);
        }
      } else {
        logger.info("需要重连节点");
        await this.reconnectDcNode(connectInfo);
      }
    }
  }
  /**
   * 获取用户信息
   * @param nftAccount NFT账户
   * @returns 用户信息
   */
  async getUserInfoWithNft(
    nftAccount: string,
  ): Promise<[User | null, Error | null]> {
    try {
      this.assertInitialized();

      const accountManager = new AccountManager(this.context);

      const res = await accountManager.getUserInfoWithNft(nftAccount);
      logger.info("获取用户信息成功:", res);
      return res;
    } catch (error) {
      return [null, error as Error];
    }
  }

  /**
   * 检查用户空间是否足够,不抛出异常
   * @param needSize 需要的空间大小
   * @returns [是否足够, 错误信息]
   */
  async ifEnoughUserSpace(
    needSize?: number,
  ): Promise<[boolean | null, Error | null]> {
    try {
      this.assertInitialized();

      const pubkeyRaw = this.context.getPubkeyRaw();
      const res = await this.context.dcChain.ifEnoughUserSpace(
        pubkeyRaw,
        needSize,
      );
      return [res, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  /**
   * 刷新用户信息,不抛出异常
   * @returns [用户信息, 错误信息]
   */
  async refreshUserInfo(): Promise<[User | null, Error | null]> {
    try {
      this.assertInitialized();

      const pubkeyRaw = this.context.getPubkeyRaw();
      if (!pubkeyRaw) {
        throw new Error("用户未登录!");
      }
      const res = await this.context.dcChain.refreshUserInfo(pubkeyRaw);
      return [res, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  /**
   * 获取用户默认数据库,不抛出异常
   * @param threadId 数据库ID
   * @param rk 读取密钥,主要用来加解密真正的数据,注意对数据记录进行加密和解密
   * @param sk 服务密钥,主要用来处理传输过程加解密,主要对数据链表头进行加密和解密
   * @param remark 备注信息
   * @returns [用户默认数据库信息, 错误信息]
   */
  async setUserDefaultDB(
    threadId: string,
    rk: string,
    sk: string,
    remark: string,
    vaccount?: string,
  ): Promise<Error | null> {
    try {
      await this.submitUserDefaultDB(threadId, rk, sk, remark, vaccount);
      return null;
    } catch (error) {
      return error as Error;
    }
  }

  /** @internal Return the exact encrypted configuration for read-back confirmation. */
  async submitUserDefaultDB(
    threadId: string, rk: string, sk: string, remark: string, vaccount?: string,
  ): Promise<Uint8Array> {
    await this.assertInitialized();
    return new AccountManager(this.context).setUserDefaultDB(threadId, rk, sk, remark, vaccount);
  }

  /**
   * 断言模块已初始化
   */
  private async assertInitialized(timeoutMs = 30000): Promise<void> {
    const start = Date.now();
    while (!this.initialized) {
      if (Date.now() - start > timeoutMs) {
        throw new Error("认证模块未初始化（超时）");
      }
      await new Promise((res) => setTimeout(res, 100)); // 每 100ms 检查一次
    }
  }
}
