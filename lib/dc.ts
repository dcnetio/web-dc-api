// dc.ts
// 主 DC 类，基于模块系统重构
import type { Multiaddr } from "@multiformats/multiaddr";
import { ChainUtil } from "./common/chain";
import type {
  DCConnectInfo,
  APPInfo,
  User,
  AccountInfo,
  Account,
} from "./common/types/types";
import { DcUtil } from "./common/dcutil";
import { type Helia } from "helia";
import { Libp2p } from "@libp2p/interface";
import { dc_protocol, isIframeOpen } from "./common/define";
import { isExpectedThreadDBAbsence } from "./implements/threaddb/db-absence";
import { DCGrpcServer } from "./implements/threaddb/net/grpcserver";
import { Ed25519PrivKey, Ed25519PubKey } from "./common/dc-key/ed25519";
import { DCContext } from "../lib/interfaces/DCContext";
import { createLogger, configureLogger, LogLevel } from "./util/logger";
import { ModuleSystem, CoreModuleName, DCModule } from "./common/module-system";
import {
  FileModule,
  AuthModule,
  CommentModule,
  DatabaseModule,
  MessageModule,
  KeyValueModule,
  ClientModule,
  CacheModule,
  AIProxyModule,
  UtilModule,
  PayModule,
  RTCModule,
  RTMModule,
  WhiteboardModule,
} from "./modules";
import { Client } from "./common/dcapi";
import { ICollectionConfig, IDBInfo } from "./implements/threaddb/core/core";
import { KeyManager } from "./common/dc-key/keyManager";
import { initializeDatabase } from "./indexDB/db";
import { sha256, uint8ArrayToHex } from "./util/utils";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { base32 } from "multiformats/bases/base32";
import {
  encodeRuntimeBytes,
  generateVirtualAccountRaw,
  hashEthExtrinsicPayload,
  VirtualAccountInitializationError,
  type VirtualAccountInitializationStage,
} from "./common/virtual-account";

const logger = createLogger("DC");

/**
 * DC主类，整合所有功能模块
 * 基于模块系统，更轻量级和可扩展
 */
export class DC implements DCContext {
  // 核心属性
  blockChainAddr: string;
  backChainAddr: string;
  dcChain: ChainUtil;
  dcNodeClient!: Helia<Libp2p>;
  dcutil: DcUtil;
  privateKey: Ed25519PrivKey | undefined | null;
  publicKey: Ed25519PubKey | undefined;
  parentPublicKey: Ed25519PubKey | undefined | null;
  dbThreadId: string = ""; // 当前用户的去中心化数据库ID
  ethAddress: string = ""; // 以太坊格式的公钥,16进制字符串
  private postLoginMaintenance: Record<string, Promise<void>> = {};
  private pendingUserDB?: {
    owner: Ed25519PubKey | undefined;
    appId?: string;
    collections: ICollectionConfig[];
    verno?: number;
    reset: boolean;
    promise: Promise<[IDBInfo | null, Error | null]>;
  };
  private storagePurchaseNonce: { signer: string; next: bigint } | null = null;
  private storagePurchaseNonceLock: Promise<void> = Promise.resolve();
  private chainTransactionLock: Promise<void> = Promise.resolve();

  // 连接相关
  public connectedDc: DCConnectInfo = {};
  public AccountBackupDc: DCConnectInfo = {};
  public Identity: string = "";
  public Blockheight: number = 0;
  public grpcServer!: DCGrpcServer;
  public appInfo: APPInfo;
  public accountInfo: AccountInfo; // 当前登录的账户信息
  public userInfo: Account | null = null;
  public dbManager: any;
  public swUrl: string = "";
  public swInited: boolean = false;

  // 模块系统
  private moduleSystem: ModuleSystem;

  // 状态标志
  private initialized: boolean = false;
  private initPromise?: Promise<boolean>;

  /**
   * 创建DC实例
   * @param options 配置选项
   */
  constructor(options: {
    wssUrl: string;
    backWssUrl: string;
    appInfo?: APPInfo;
    swUrl?: string;
    logLevel?: LogLevel;
    names?: string[];
    /** Isolate libp2p identity and stores for independent apps on the same origin. */
    nodeNamespace?: string;
  }) {
    this.blockChainAddr = options.wssUrl;
    this.backChainAddr = options.backWssUrl;
    this.swUrl = options.swUrl || "";
    this.dcChain = new ChainUtil();
    this.dcutil = new DcUtil(this.dcChain, options.nodeNamespace);
    // //todo 发布注释 remove
    //  this.dcutil.defaultPeerId = "12D3KooWEGzh4AcbJrfZMfQb63wncBUpscMEEyiMemSWzEnjVCPf";
    // //todo remove end
    this.appInfo = options.appInfo || ({} as APPInfo);
    this.accountInfo = {} as AccountInfo;

    // 设置日志级别
    if (options.logLevel !== undefined) {
      configureLogger({ level: options.logLevel });
    }

    // 创建模块系统
    this.moduleSystem = new ModuleSystem(this);

    // 注册核心模块
    this.registerCoreModules(options.names || []);
  }

  private runPostLoginMaintenance(
    threadid: string,
    task: (isIOS: boolean) => void | Promise<void>,
  ): void {
    const isIOS = this.isIOSBrowser();
    const enqueue = () => {
      const previous = this.postLoginMaintenance[threadid] || Promise.resolve();
      const queued = previous
        .catch(() => undefined)
        .then(() => task(isIOS))
        .catch((error) => {
          logger.warn("登录后的数据库维护失败:", error);
        })
        .finally(() => {
          if (this.postLoginMaintenance[threadid] === queued) {
            delete this.postLoginMaintenance[threadid];
          }
        });
      this.postLoginMaintenance[threadid] = queued;
    };

    if (isIOS) {
      setTimeout(enqueue, 30000);
      return;
    }
    enqueue();
  }

  private isIOSBrowser(): boolean {
    return (
      typeof navigator !== "undefined" &&
      /iPhone|iPad|iPod/i.test(navigator.userAgent)
    );
  }

  /**
   * 注册核心模块
   */
  private registerCoreModules(names: string[] = []): void {
    if (names && names.length > 0) {
      // 注册自定义模块
      for (const name of names) {
        const module = this.moduleSystem.getModule(name);
        if (module) {
          this.moduleSystem.registerModule(module);
        } else {
          logger.warn(`模块 ${name} 不存在，跳过注册`);
        }
      }
    } else {
      // 注册核心功能模块
      this.moduleSystem.registerModule(new FileModule(this.swUrl || ""));
      this.moduleSystem.registerModule(new AuthModule());
      this.moduleSystem.registerModule(new PayModule());
      this.moduleSystem.registerModule(new CommentModule());
      this.moduleSystem.registerModule(new DatabaseModule());
      this.moduleSystem.registerModule(new MessageModule());
      this.moduleSystem.registerModule(new KeyValueModule());
      this.moduleSystem.registerModule(new ClientModule());
      this.moduleSystem.registerModule(new CacheModule());
      this.moduleSystem.registerModule(new AIProxyModule());
      this.moduleSystem.registerModule(new UtilModule());
      this.moduleSystem.registerModule(new RTCModule());
      this.moduleSystem.registerModule(new RTMModule());
      this.moduleSystem.registerModule(new WhiteboardModule());
    }

    logger.info("核心模块注册完成");
  }

  /**
   * 注册自定义模块
   * @param module 要注册的模块
   * @returns 是否注册成功
   */
  registerModule(module: DCModule): boolean {
    return this.moduleSystem.registerModule(module);
  }

  /**
   * 初始化DC实例
   * backStep 0-注册模块成功，1-链节点连接成功，2-节点连接成功，3-初始化模块成功，
   * @returns 是否成功初始化
   */
  init = async (
    backStep?: (step: number) => Promise<void>,
  ): Promise<boolean> => {
    if (this.initPromise) return this.initPromise;
    if (this.initialized) return true;
    this.initPromise = this.initializeDC(backStep);
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = undefined;
    }
  };

  private async initializeDC(backStep?: (step: number) => Promise<void>): Promise<boolean> {
    backStep && (await backStep(0));

    let createChain = false;
    try {
      // 尝试创建主链接
      logger.info("尝试连接主链: " + this.blockChainAddr);
      createChain = await this.dcChain.create(this.blockChainAddr);

      if (!createChain) {
        // 换个路径重新创建
        logger.info("主链连接失败，尝试备用链: " + this.backChainAddr);
        createChain = await this.dcChain.create(this.backChainAddr);

        if (!createChain) {
          logger.error("dcchainapi 初始化失败: 无法连接任何链");
          return false;
        }
      }

      backStep && (await backStep(1));
      // 链节点已连接
      logger.info("链节点连接成功");

      // 创建节点客户端
      this.dcNodeClient = await this.dcutil?._createHeliaNode();
      logger.info("Helia节点创建成功");

      // 启动GRPC服务器
      this.grpcServer = new DCGrpcServer(this.dcNodeClient.libp2p, dc_protocol);
      this.grpcServer.start();
      logger.info("GRPC服务器启动成功");

      // 获取默认dc节点地址
      let nodeAddr = await this.dcutil?.getDefaultDcNodeAddr();
      if (nodeAddr) {
        logger.info("获取DC节点地址成功: " + nodeAddr.toString());

        try {
          // 拨号连接到节点
          const connection = await this.dcNodeClient?.libp2p.dial(nodeAddr, {
            signal: AbortSignal.timeout(5000),
          });
          logger.info("连接到DC节点成功");

          this.connectedDc.nodeAddr = nodeAddr; // 当前地址
          this.connectedDc.client = await this.newDcClient(nodeAddr);

          backStep && (await backStep(2));
          // 初始化所有模块
          const modulesInitialized = await this.moduleSystem.initializeAll();
          if (!modulesInitialized) {
            logger.error("模块初始化失败");
            return false;
          }
          // 在这里设置初始化标志，确保后续模块方法可以正常访问
          this.initialized = true;
          // 设置默认私钥
          const seed = crypto.getRandomValues(new Uint8Array(32));
          this.privateKey = Ed25519PrivKey.fromSeed(seed);
          const pubKey = this.privateKey.publicKey;
          this.publicKey = pubKey;

          // 是iframe打开的需要存储登录信息
          if (isIframeOpen()) {
            // indexDB初始
            initializeDatabase();
          }
          // 默认身份就绪后再恢复微信登录，避免覆盖钱包公钥。普通启动不查询钱包。
          await this.auth?.resumeWechatLogin();
          backStep && (await backStep(3));
          backStep && (await backStep(4));
          return true;
        } catch (error) {
          logger.error("连接到DC节点失败:", error);
          return false;
        }
      } else {
        logger.error("获取DC节点地址失败");
        return false;
      }
    } catch (error) {
      logger.error("DC初始化失败:", error);
      return false;
    }
  }

  setAppInfo(appInfo: APPInfo): void {
    this.appInfo = appInfo;
  }

  setAccountInfo(accountInfo: AccountInfo): void {
    // 旧版 DApp 会把 getLoginInfo() 的整个结果传回。顶层 account 是存储公钥，
    // 当前登录的展示资料和钱包地址保存在已校验的 accountInfo 中。
    this.accountInfo = this.userInfo?.accountInfo && Object.is(accountInfo, this.userInfo)
      ? this.userInfo.accountInfo
      : accountInfo;
  }

  async Bc_GetStoragePrices(): Promise<unknown[]> {
    const chainApi = this.getChainApi();
    const storagePackages = await (
      chainApi.query as any
    ).dcNode.storagePackages();
    const raw = storagePackages.toJSON();

    if (!Array.isArray(raw)) {
      throw new Error("链上存储套餐数据格式无效");
    }
    // 链上返回数组 [packageId, spaceSizeBytes, price, duration, extra]，转为对象
    return raw.map((item: any) => {
      const storagePackage = Array.isArray(item)
        ? {
            packageId: Number(item[0] ?? 0),
            spaceSize: Number(item[1] ?? 0),
            price: item[2] ?? "0",
          }
        : item;
      return {
        ...storagePackage,
        // u128 的 JSON 值可能是十六进制，保留精度并统一返回十进制字符串。
        price: BigInt(String(storagePackage.price ?? "0")).toString(10),
      };
    });
  }

  async Bc_SubscribeStorage(packageId: number): Promise<void> {
    const targetAccount = this.getStorageOwnerAddress();
    const storagePackage = await this.getStoragePackage(packageId);
    const chainApi = this.getChainApi();
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.purchaseStorage(
        targetAccount,
        packageId,
        storagePackage.price,
      ),
    );
  }

  async Bc_SubscribeStorageForNFTAccount(
    packageId: number,
    nftAccount: string,
  ): Promise<void> {
    if (!nftAccount.trim()) {
      throw new Error("NFT 账户不能为空");
    }

    const chainApi = this.getChainApi();
    const accountHash = await sha256(new TextEncoder().encode(nftAccount));
    const targetAccount = await (
      chainApi.query as any
    ).dcNode.nftToWalletAccount(`0x${uint8ArrayToHex(accountHash)}`);
    const resolvedAccount = targetAccount.isSome
      ? targetAccount.unwrap()
      : targetAccount;

    if (targetAccount.isNone || this.isEmptyAccountId(resolvedAccount)) {
      throw new Error("NFT 账户未绑定链上钱包账户");
    }

    const storagePackage = await this.getStoragePackage(packageId);
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.purchaseStorage(
        resolvedAccount.toString(),
        packageId,
        storagePackage.price,
      ),
    );
  }

  Dc_GeneratevirAccount(): string {
    return new Ed25519PubKey(generateVirtualAccountRaw()).string();
  }

  async Bc_GetBlockChainHeight(): Promise<number> {
    return this.dcChain.getBlockHeight();
  }

  async Bc_BindVirAccount(virAccount: string): Promise<void> {
    if (!this.privateKey || !this.publicKey) {
      throw new Error("请先登录后绑定虚拟账号");
    }
    const virAccountRaw = Ed25519PubKey.unmarshalString(virAccount).raw;
    const signature = await this.privateKey.sign(virAccountRaw);
    const chainApi = this.getChainApi();
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.bindVirtualAccount(
        `0x${uint8ArrayToHex(virAccountRaw)}`,
        `0x${uint8ArrayToHex(this.publicKey.raw)}`,
        `0x${uint8ArrayToHex(signature)}`,
      ),
    );
  }

  async Bc_GetVirAccountInfo(
    virAccount: string,
  ): Promise<Record<string, unknown>> {
    const raw = Ed25519PubKey.unmarshalString(virAccount).raw;
    const value = await (
      this.getChainApi().query as any
    ).dcNode.virtualAccounts(`0x${uint8ArrayToHex(raw)}`);
    const info = value?.toJSON?.();
    if (info === null || info === undefined) {
      throw new Error("虚拟账号不存在");
    }
    return info as Record<string, unknown>;
  }

  async Bc_SetVirAccountXChainInfo(
    virAccount: string,
    chainId: number,
    chainAccount: string,
    signType: number,
    assetId: string,
    signature: string,
  ): Promise<void> {
    this.assertU32(chainId, "chainId");
    this.assertU32(signType, "signType");
    const chainApi = this.getChainApi();
    const chainAccountValue = chainAccount.startsWith("0x")
      ? chainAccount
      : `0x${uint8ArrayToHex(new TextEncoder().encode(chainAccount))}`;
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.setVirtualAccountCrossInfo(
        this.virtualAccountId(virAccount),
        chainId,
        chainAccountValue,
        signType,
        this.utf8Hex(assetId),
        this.normalizeHex(signature),
      ),
    );
  }

  async Bc_LockVirAccountForXChain(
    virAccount: string,
    toAccount: string,
    unlockHeight: number,
    extra: string,
    lockSignature: string,
  ): Promise<void> {
    this.assertU32(unlockHeight, "unlockHeight");
    const chainApi = this.getChainApi();
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.lockVirtualAccountTransferInfo(
        this.virtualAccountId(virAccount),
        this.virtualAccountId(toAccount),
        unlockHeight,
        this.utf8Hex(extra),
        this.normalizeHex(lockSignature),
      ),
    );
  }

  async Bc_ApplyReceiveVirAccount(
    virAccount: string,
    receiver: string,
    signatureForAssetId: string,
  ): Promise<void> {
    const chainApi = this.getChainApi();
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.applyReceiveVirtualAccount(
        this.virtualAccountId(virAccount),
        this.virtualAccountId(receiver),
        this.normalizeHex(signatureForAssetId),
      ),
    );
  }

  async Bc_ApplyTransferVirAccount(
    virAccount: string,
    toPubkey: string,
    blockheight: number,
    transferSignature: string,
  ): Promise<void> {
    this.assertU32(blockheight, "blockheight");
    const chainApi = this.getChainApi();
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.applyTransferVirtualAccount(
        this.virtualAccountId(virAccount),
        this.virtualAccountId(toPubkey),
        blockheight,
        this.normalizeHex(transferSignature),
      ),
    );
  }

  async Bc_ChangeVirtualControlAccount(
    virAccount: string,
    controlAccount: string,
    blockheight: number,
    signature: string,
  ): Promise<void> {
    this.assertU32(blockheight, "blockheight");
    const chainApi = this.getChainApi();
    await this.submitChainTransaction(
      (chainApi.tx as any).dcNode.changeVirtualControlAccount(
        this.virtualAccountId(virAccount),
        this.virtualAccountId(controlAccount),
        blockheight,
        this.normalizeHex(signature),
      ),
    );
  }

  async InitvirAccount(timeoutSeconds: number): Promise<string> {
    await this.preflightVirtualAccountInitialization(timeoutSeconds);
    const virAccount = this.Dc_GeneratevirAccount();
    return this.initializeVirtualAccount(virAccount, timeoutSeconds, true);
  }

  async ResumeInitvirAccount(
    virAccount: string,
    timeoutSeconds: number,
  ): Promise<string> {
    await this.preflightVirtualAccountInitialization(timeoutSeconds);
    this.virtualAccountId(virAccount);
    return this.initializeVirtualAccount(virAccount, timeoutSeconds, false);
  }

  async Va_InitvirAccount(timeoutSeconds: number): Promise<string> {
    return this.InitvirAccount(timeoutSeconds);
  }

  private async preflightVirtualAccountInitialization(
    timeoutSeconds: number,
  ): Promise<void> {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new Error("超时时间必须大于 0 秒");
    }
    if (!this.privateKey || !this.publicKey) {
      throw new Error("请先登录后初始化虚拟账号");
    }

    const auth = this.auth;
    const comment = this.comment;
    if (!auth || !comment) {
      throw new Error("初始化虚拟账号需要启用账号和评论模块");
    }
    if (!this.connectedDc.client || !this.connectedDc.nodeAddr) {
      throw new Error("尚未连接 DC 节点");
    }
    if (!this.AccountBackupDc.client || !this.AccountBackupDc.nodeAddr) {
      await auth.getAccountBackupDc();
    }
    if (!this.AccountBackupDc.client || !this.AccountBackupDc.nodeAddr) {
      throw new Error("尚未连接账号备份节点");
    }
    await this.getChainSignerAddress();
  }

  private async initializeVirtualAccount(
    virAccount: string,
    timeoutSeconds: number,
    bindChain: boolean,
  ): Promise<string> {
    const publicKey = this.publicKey;
    const auth = this.auth;
    const comment = this.comment;
    if (!publicKey || !auth || !comment) {
      throw new Error("虚拟账号初始化依赖已不可用");
    }
    const deadline = Date.now() + timeoutSeconds * 1000;
    const ownerHex = uint8ArrayToHex(publicKey.raw).toLowerCase();
    let stage: VirtualAccountInitializationStage = "chain-binding";

    try {
      if (bindChain) {
        await this.Bc_BindVirAccount(virAccount);
      } else {
        try {
          const info = await this.Bc_GetVirAccountInfo(virAccount);
          const owner = info.dcOwnerAccount ?? info.dc_owner_account;
          if (this.accountIdHex(owner) !== ownerHex) {
            throw new Error("虚拟账号不属于当前登录账号");
          }
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "虚拟账号不属于当前登录账号"
          ) {
            throw error;
          }
          if (error instanceof Error && error.message === "虚拟账号不存在") {
            await this.Bc_BindVirAccount(virAccount);
          } else {
            throw error;
          }
        }
      }

      stage = "chain-confirmation";
      await this.waitUntil(
        deadline,
        async () => {
          try {
            const info = await this.Bc_GetVirAccountInfo(virAccount);
            const owner = info.dcOwnerAccount ?? info.dc_owner_account;
            return this.accountIdHex(owner) === ownerHex;
          } catch {
            return false;
          }
        },
        "等待虚拟账号绑定超时",
      );

      let storageIdentityBound = false;
      try {
        const userInfo = await this.dcChain.getUserInfoWithAccount(
          this.virtualAccountId(virAccount),
        );
        storageIdentityBound = Boolean(userInfo.encNftAccount);
      } catch {
        storageIdentityBound = false;
      }

      if (!storageIdentityBound) {
        stage = "storage-identity-binding";
        const passwordBytes = crypto.getRandomValues(new Uint8Array(32));
        const password = base32.encode(passwordBytes);
        const [bindStatus, bindError] = await auth.bindNFTAccountForVAccount(
          virAccount,
          password,
          "000000",
          virAccount,
        );
        if (bindStatus !== 0 && bindStatus !== 1 && bindStatus !== 2) {
          throw (
            bindError || new Error(`绑定虚拟账号存储身份失败: ${bindStatus}`)
          );
        }

        stage = "storage-identity-confirmation";
        await this.waitUntil(
          deadline,
          async () => {
            try {
              const userInfo = await this.dcChain.getUserInfoWithAccount(
                this.virtualAccountId(virAccount),
              );
              return Boolean(userInfo.encNftAccount);
            } catch {
              return false;
            }
          },
          "等待虚拟账号存储身份绑定超时",
        );
      }

      stage = "offchain-space";
      try {
        const userInfo = await this.dcChain.getUserInfoWithAccount(
          this.virtualAccountId(virAccount),
        );
        if (userInfo.offchainSpace > 0) {
          return virAccount;
        }
      } catch {
        // Let AddUserOffChainSpace return the authoritative storage-node error.
      }
      const [spaceAdded, spaceError] =
        await comment.addUserOffChainSpace(virAccount);
      if (spaceError || !spaceAdded) {
        throw spaceError || new Error("初始化虚拟账号存储空间失败");
      }
      return virAccount;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new VirtualAccountInitializationError(
        message,
        virAccount,
        stage,
        error,
      );
    }
  }

  private async waitUntil(
    deadline: number,
    predicate: () => Promise<boolean>,
    timeoutMessage: string,
  ): Promise<void> {
    while (Date.now() < deadline) {
      if (await predicate()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(timeoutMessage);
  }

  private accountIdHex(value: unknown): string {
    if (typeof value === "string") {
      return value.replace(/^0x/, "").toLowerCase();
    }
    if (Array.isArray(value)) {
      return uint8ArrayToHex(Uint8Array.from(value as number[])).toLowerCase();
    }
    if (value instanceof Uint8Array) {
      return uint8ArrayToHex(value).toLowerCase();
    }
    return "";
  }

  private virtualAccountId(account: string): string {
    return `0x${uint8ArrayToHex(Ed25519PubKey.unmarshalString(account).raw)}`;
  }

  private normalizeHex(value: string): string {
    const normalized = value.startsWith("0x") ? value : `0x${value}`;
    if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(normalized)) {
      throw new Error("签名必须是十六进制字节串");
    }
    return normalized;
  }

  private utf8Hex(value: string): string {
    return encodeRuntimeBytes(value);
  }

  private assertU32(value: number, name: string): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new Error(`${name} 必须是 0 到 4294967295 之间的整数`);
    }
  }

  private getChainApi() {
    if (!this.initialized || !this.dcChain.dcchainapi) {
      throw new Error("区块链尚未初始化");
    }
    return this.dcChain.dcchainapi;
  }

  private async getChainSignerAddress(): Promise<string> {
    const addresses = [
      this.ethAddress,
      this.userInfo?.ethAccount,
      this.accountInfo?.account,
    ];
    const signerAddress = addresses.find((address) =>
      /^0x[0-9a-fA-F]{40}$/.test(address || ""),
    );
    if (signerAddress) {
      this.ethAddress = signerAddress;
      return signerAddress;
    }
    const [walletAddress, walletError] =
      (await this.auth?.getEvmAccountFromWallet()) ?? [
        null,
        new Error("钱包认证模块不可用"),
      ];
    if (walletError || !walletAddress) {
      throw walletError || new Error("请重新登录后使用主账户支付存储套餐");
    }
    return walletAddress;
  }

  private getStorageOwnerAddress(): string {
    const publicKey = this.parentPublicKey?.raw;
    if (!publicKey || publicKey.length !== 32) {
      throw new Error("请重新登录后使用当前账户兑换存储套餐");
    }
    return `0x${uint8ArrayToHex(publicKey)}`;
  }

  private isEmptyAccountId(account: any): boolean {
    const accountId = account?.toString?.() || "";
    return !accountId || accountId === "0x" || /^0x0+$/.test(accountId);
  }

  private async getStoragePackage(
    packageId: number,
  ): Promise<{ price: string }> {
    if (
      !Number.isInteger(packageId) ||
      packageId < 0 ||
      packageId > 0xffffffff
    ) {
      throw new Error("存储套餐 ID 无效");
    }

    const packages = await this.Bc_GetStoragePrices();
    const storagePackage = packages.find(
      (item: any) => Number(item.packageId ?? item.package_id) === packageId,
    ) as any;
    const price = storagePackage?.price;

    if (price === undefined || price === null) {
      throw new Error("指定存储套餐不存在");
    }
    const normalizedPrice = String(price);
    if (!/^\d+$/.test(normalizedPrice)) {
      throw new Error("链上存储套餐价格无效");
    }
    return { price: normalizedPrice };
  }

  private getDispatchErrorMessage(dispatchError: any): string {
    if (dispatchError?.isModule) {
      try {
        const chainApi = this.getChainApi();
        const decoded = chainApi.registry.findMetaError(dispatchError.asModule);
        return `${decoded.section}.${decoded.name}: ${decoded.docs.join(" ")}`;
      } catch {
        // Fall back to the codec's textual form if runtime metadata is unavailable.
      }
    }
    return dispatchError?.toString?.() || "链上交易执行失败";
  }

  private async submitChainTransaction(transaction: any): Promise<void> {
    let releaseLock: (() => void) | undefined;
    const previousLock = this.chainTransactionLock;
    this.chainTransactionLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await previousLock;

    let signerAddress = "";
    let nonce: bigint | undefined;
    try {
      const chainApi = this.getChainApi();
      signerAddress = await this.getChainSignerAddress();
      nonce = await this.reserveStoragePurchaseNonce(chainApi, signerAddress);
      const runtimeVersion = await chainApi.rpc.state.getRuntimeVersion();
      const genesisHash = await chainApi.rpc.chain.getBlockHash(0);
      const method = transaction.method.toU8a();
      const era = new Uint8Array([0]);
      const compactNonce = this.encodeCompact(nonce);
      const compactTip = new Uint8Array([0]);
      const specVersion = this.encodeU32(runtimeVersion.specVersion.toNumber());
      const transactionVersion = this.encodeU32(
        runtimeVersion.transactionVersion.toNumber(),
      );
      const genesis = genesisHash.toU8a();
      const payload = this.concatBytes(
        method,
        era,
        compactNonce,
        compactTip,
        specVersion,
        transactionVersion,
        genesis,
        genesis,
      );
      const payloadHash = hashEthExtrinsicPayload(payload);
      const [walletSignature, signingError] =
        (await this.auth?.signRawDigestWithWallet(
          `0x${bytesToHex(payloadHash)}`,
        )) ?? [null, new Error("钱包认证模块不可用")];
      if (signingError || !walletSignature?.signature) {
        throw signingError || new Error("交易签名失败");
      }
      const signature = hexToBytes(
        walletSignature.signature.replace(/^0x/, ""),
      );
      if (signature.length !== 65) {
        throw new Error("钱包返回的 ECDSA 签名长度无效");
      }
      const signer = hexToBytes(signerAddress.slice(2));
      const body = this.concatBytes(
        new Uint8Array([0x84]),
        signer,
        signature,
        era,
        compactNonce,
        compactTip,
        method,
      );
      const extrinsic = `0x${bytesToHex(this.concatBytes(this.encodeCompact(BigInt(body.length)), body))}`;
      const rpcProvider = (
        chainApi as unknown as {
          _rpcCore: {
            provider: {
              send: (method: string, params: unknown[]) => Promise<unknown>;
            };
          };
        }
      )._rpcCore.provider;
      await rpcProvider.send("author_submitExtrinsic", [extrinsic]);
    } catch (error) {
      if (signerAddress && nonce !== undefined) {
        this.invalidateStoragePurchaseNonce(signerAddress, nonce);
      }
      throw error;
    } finally {
      releaseLock?.();
    }
  }

  private async reserveStoragePurchaseNonce(
    chainApi: any,
    signerAddress: string,
  ): Promise<bigint> {
    let releaseLock: (() => void) | undefined;
    const previousLock = this.storagePurchaseNonceLock;
    this.storagePurchaseNonceLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await previousLock;

    try {
      let pendingNonce: bigint;
      try {
        const nextIndex =
          await chainApi.rpc.system.accountNextIndex(signerAddress);
        pendingNonce = BigInt(nextIndex.toString());
      } catch {
        const accountInfo = await chainApi.query.system.account(signerAddress);
        pendingNonce = BigInt(accountInfo.nonce.toString());
      }

      const normalizedSigner = signerAddress.toLowerCase();
      if (
        !this.storagePurchaseNonce ||
        this.storagePurchaseNonce.signer !== normalizedSigner ||
        pendingNonce > this.storagePurchaseNonce.next
      ) {
        this.storagePurchaseNonce = {
          signer: normalizedSigner,
          next: pendingNonce,
        };
      }

      const nonce = this.storagePurchaseNonce.next;
      this.storagePurchaseNonce.next = nonce + 1n;
      return nonce;
    } finally {
      releaseLock?.();
    }
  }

  private invalidateStoragePurchaseNonce(
    signerAddress: string,
    nonce: bigint,
  ): void {
    const normalizedSigner = signerAddress.toLowerCase();
    if (
      this.storagePurchaseNonce?.signer === normalizedSigner &&
      this.storagePurchaseNonce.next === nonce + 1n
    ) {
      this.storagePurchaseNonce = null;
    }
  }

  private encodeCompact(value: bigint): Uint8Array {
    if (value < 0n) throw new Error("紧凑整数不能为负数");
    if (value < 1n << 6n) return new Uint8Array([Number(value << 2n)]);
    if (value < 1n << 14n) {
      const encoded = Number((value << 2n) | 1n);
      return new Uint8Array([encoded & 0xff, encoded >> 8]);
    }
    if (value < 1n << 30n) {
      const encoded = Number((value << 2n) | 2n);
      return new Uint8Array([
        encoded & 0xff,
        (encoded >> 8) & 0xff,
        (encoded >> 16) & 0xff,
        encoded >> 24,
      ]);
    }
    const bytes: number[] = [];
    let current = value;
    while (current > 0n) {
      bytes.push(Number(current & 0xffn));
      current >>= 8n;
    }
    if (bytes.length < 4 || bytes.length > 67)
      throw new Error("紧凑整数超出编码范围");
    return new Uint8Array([((bytes.length - 4) << 2) | 3, ...bytes]);
  }

  private encodeU32(value: number): Uint8Array {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    return bytes;
  }

  private concatBytes(...parts: Uint8Array[]): Uint8Array {
    const result = new Uint8Array(
      parts.reduce((length, part) => length + part.length, 0),
    );
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }

  /**
   * 获取当前用户的去中心数据库信息,如果用户数据库不存在,则会自动创建
   * @param collections 集合配置数组，定义数据库中的集合结构
   * @param reset 是否重置数据库，默认为false,如果为true，则会重置数据库,原来的数据会丢失,应该只在开发调试时使用
   * @returns 当前用户的数据库信息
   */
  async initUserDB(
    collections: ICollectionConfig[],
    verno?: number, //版本编码,当版本编码变化时，需要重构表结构
    reset?: boolean,
  ): Promise<[IDBInfo | null, Error | null]> {
    const owner = this.publicKey;
    const appId = this.appInfo?.appId;
    const isCurrent = () => this.publicKey === owner && this.appInfo?.appId === appId;
    // Share identical requests. A different schema or reset must re-read the
    // confirmed configuration after the current initialization finishes.
    while (this.pendingUserDB) {
      const pending = this.pendingUserDB;
      if (pending.owner !== owner || pending.appId !== appId) break;
      if (pending.reset === !!reset && pending.verno === verno &&
          pending.collections.length === collections.length &&
          collections.every((entry, i) => entry === pending.collections[i])) {
        return pending.promise;
      }
      const [, error] = await pending.promise;
      if (!isCurrent()) return [null, new Error("数据库初始化期间账号或应用已切换")];
      if (error && !reset) return [null, error];
    }
    const promise = this.openUserDB(collections, verno, !!reset, isCurrent);
    this.pendingUserDB = { owner, appId, collections, verno, reset: !!reset, promise };
    try {
      return await promise;
    } finally {
      if (this.pendingUserDB?.promise === promise) this.pendingUserDB = undefined;
    }
  }

  private async openUserDB(
    collections: ICollectionConfig[], verno: number | undefined, reset: boolean, isCurrent: () => boolean,
  ): Promise<[IDBInfo | null, Error | null]> {
    const checkSession = () => {
      if (!isCurrent()) throw new Error("数据库初始化期间账号或应用已切换");
    };
    const dbName = "user_threaddb";
    let userInfo: User | null = null;
    try {
      this.assertInitialized();
      if (!this.auth) {
        return [null, new Error("用户模块不存在")];
      }
      const [user, err] = await this.auth.refreshUserInfo();
      checkSession();
      if (err) {
        return [null, err];
      }
      if (!user) {
        return [null, new Error("用户信息不存在")];
      }
      userInfo = user;

      if (!reset && userInfo && userInfo.dbConfig) {
        // 如果存在dbConfig，说明已经设置了应用数据库,进行解密
        try {
          const [dbConfig, err] = await this.auth.decrypt(userInfo.dbConfigRaw);
          checkSession();
          if (err || !dbConfig) {
            return [null, err || new Error("用户数据库配置解密失败")];
          }
          const threadDBInfo = new TextDecoder().decode(dbConfig);
          const threadDBInfos = threadDBInfo ? threadDBInfo.split("|") : [];
          if (threadDBInfos[0]?.trim() && threadDBInfos[1]?.trim() && threadDBInfos[2]?.trim()) {
            const threadid = threadDBInfos[0] || "";
            const rk = threadDBInfos[1] || "";
            const sk = threadDBInfos[2] || "";
            const fid = threadDBInfos[3] || ""; //预加载记录文件ID
            const preCount = threadDBInfos[4] || 0; //预加载记录条数//todo 回复
            // const preCount =  0; //预加载记录条数 //todo remove

            //判断本地是否存在数据库
            if (!this.db) {
              return [null, new Error("数据库模块不存在")];
            }
            const [dbinfo, error] = await this.db.getDBInfo(threadid);
            checkSession();
            if (error && !isExpectedThreadDBAbsence(error)) return [null, error];
            if (dbinfo != null && !error) {
              //本地数据库存在,检查是否需要表结构升级
              if (verno) {
                //获取本地localVersion
                const localVersion = await this.db.loadVerno(threadid);
                checkSession();
                // 同版本也检查缺失的集合和索引，但只持久化变更项。
                const upgradeError = await this.db.upgradeCollections(threadid, collections);
                checkSession();
                if (upgradeError) return [null, upgradeError];
                if (localVersion !== verno) await this.db.saveVerno(threadid, verno);
              }
              checkSession();
              this.runPostLoginMaintenance(threadid, async (isIOS) => {
                if (!isCurrent() || this.dbThreadId !== threadid) {
                  logger.info("跳过已失效会话的数据库维护");
                  return;
                }
                // 先确保本地容量，再写入远端拉取的数据。
                await this.autoExpandDBSpace(this, threadid);
                if (!isCurrent() || this.dbThreadId !== threadid) return;
                // iOS 保留必要的数据拉取，但不使用多节点并发，减少首页内存峰值。
                const refreshErr = await this.db!.refreshDBFromDC(
                  threadid,
                  !isIOS,
                );
                if (refreshErr) {
                  console.warn("后台刷新数据库失败:", refreshErr);
                  return;
                }
                try {
                  const [counts, countErr] =
                    await this.db!.getDBRecordsCount(threadid);
                  if (!countErr && counts >= Number(preCount) + 1000 &&
                      await this.db!.historyComplete(threadid) && this.dbThreadId === threadid) {
                    const [threadInfo, fileBytes, exportErr] =
                      await this.db!.exportDBToFile(
                        threadid,
                        "db-export.txt",
                        rk,
                        false,
                      );
                    if (!exportErr && fileBytes) {
                      const file = new File(
                        [fileBytes as any],
                        "db-export.txt",
                        { type: "text/plain" },
                      );
                      const fileMod = this.file;
                      if (fileMod) {
                        const [fileId, addErr] = await fileMod.addFile(
                          file,
                          "",
                          () => {},
                        );
                        if (!addErr && fileId) {
                          // Bind the exported heads and all encrypted rows to the account configuration.
                          if (!isCurrent() || this.dbThreadId !== threadid) return;
                          const digest = bytesToHex(await sha256(fileBytes));
                          if (!isCurrent() || this.dbThreadId !== threadid) return;
                          const remark = `${fileId}|${counts}|v1:${digest}`;
                          const confirmed = await this.setUserDefaultDB(
                            this,
                            threadid,
                            rk,
                            sk,
                            remark,
                          );
                          if (confirmed) {
                            logger.info("用户数据库快照已更新至 DC，文件 ID " + fileId);
                          } else {
                            logger.warn("快照文件已上传，但尚未确认账户已关联本次快照");
                          }
                        }
                      }
                    }
                  }
                } catch (e) {
                  logger.warn("检查或导出本地数据库记录出错:", e);
                }
                // 导出维护完成后再回推，避免拉取、导出和同步同时占用内存。
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, isIOS ? 3000 : 5000);
                });
                if (!this.db || !isCurrent() || this.dbThreadId !== threadid) return;
                const syncErr = await this.db.syncDBToDC(threadid);
                if (syncErr) {
                  console.warn("后台同步数据库失败:", syncErr);
                  return;
                }
              });
              this.dbThreadId = dbinfo.id;
              return [dbinfo, null];
            } else if (threadid != "") {
              //本地数据库不存在,从DC同步
              let snapshotReady = false;
              const syncError = await this.db.syncDbFromDC(
                threadid,
                dbName,
                "",
                rk,
                sk,
                true,
                collections,
                fid,
                !this.isIOSBrowser(),
                threadDBInfos[5],
                () => { snapshotReady = true; },
              );
              if (syncError) return [null, syncError];
              checkSession();
              const [dbinfo, error] = await this.db.getDBInfo(threadid);
              checkSession();
              if (dbinfo != null && !error) {
                this.dbThreadId = dbinfo.id;
                // Let the home page read the verified snapshot immediately.
                // Use the same in-flight refresh as the UI, including on iOS.
                const catchUp = snapshotReady
                  ? this.db.refreshDBFromDC(threadid, !this.isIOSBrowser())
                      .catch((error: Error) => error)
                  : undefined;
                this.runPostLoginMaintenance(threadid, async (isIOS) => {
                  if (!isCurrent() || this.dbThreadId !== threadid) {
                    logger.info("跳过已失效会话的数据库维护");
                    return;
                  }
                  await this.autoExpandDBSpace(this, threadid);
                  if (!isCurrent() || this.dbThreadId !== threadid) return;
                  // Retry a failed early refresh after capacity maintenance.
                  if (catchUp && !(await catchUp)) return;
                  if (!isCurrent() || this.dbThreadId !== threadid) return;
                  const refreshErr = await this.db!.refreshDBFromDC(
                    threadid,
                    !isIOS,
                  );
                  if (refreshErr) {
                    console.warn("后台刷新数据库失败:", refreshErr);
                    return;
                  }
                });
                return [dbinfo, null]; //返回dbinfo;
              } else {
                // 获取DB失败
                return [null, error ? error : new Error("获取DB失败")];
              }
            }
          }
          return [null, new Error("用户数据库配置不完整，已停止自动建库")];
        } catch (error: any) {
          return [null, error];
        }
      }
      if (!this.util) {
        return [null, new Error("util模块不存在")];
      }
      if (!this.db) {
        return [null, new Error("数据库模块不存在")];
      }
      //数据库不存在，创建应用数据库
      const rk = this.util.createSymmetricKey();
      const sk = this.util.createSymmetricKey();
      // 初始化DB数据库结构
      const [threadId, newDBError] = await this.db.newDB(
        dbName,
        rk.toString(),
        sk.toString(),
        collections,
      );
      checkSession();
      if (newDBError || !threadId) {
        return [null, newDBError || new Error("创建数据库未返回有效的线程 ID")];
      }
      if (threadId) {
        //数据库创建成功
        // 设置用户默认DB
        const setUserDefaultDBRes = await this.setUserDefaultDB(
          this,
          threadId,
          rk.toString(),
          sk.toString(),
        );
        checkSession();
        if (!setUserDefaultDBRes) {
          // 设置用户默认DB失败
          return [null, new Error("设置用户去中心DB失败")];
        }
      }
      if (!this.db) {
        return [null, new Error("数据库模块不存在")];
      }
      const [dbinfo, error] = await this.db.getDBInfo(threadId);
      checkSession();
      if (dbinfo != null && !error) {
        this.dbThreadId = dbinfo.id;
        return [dbinfo, null]; //返回dbinfo;
      } else {
        this.dbThreadId = "";
        // 获取DB失败
        return [null, error];
      }
    } catch (error: any) {
      return [null, error];
    }
  }

  // 自动扩容
  private async autoExpandDBSpace(
    dc: DC,
    DBThreadid: string,
  ): Promise<boolean> {
    //获取当前DB的可用空间
    if (!dc.db) {
      return false;
    }
    return dc.db.autoExpandDBSpace(DBThreadid, 50 * 1024 * 1024);
  }

  // 设置用户DB
  private async setUserDefaultDB(
    dc: DC,
    DBThreadid: string,
    rk: string,
    sk: string,
    remark?: string,
  ): Promise<boolean> {
    try {
      const auth = dc.auth;
      if (!auth) return false;
      const expected = await auth.submitUserDefaultDB(DBThreadid, rk, sk, remark || "");
      return await this.checkSetUserDefaultDB(dc, expected);
    } catch {
      return false;
    }
  }

  // Compare the exact submitted ciphertext. A previous configuration can
  // remain visible until the chain updates. No wallet decryption is needed.
  private async checkSetUserDefaultDB(dc: DC, expected: Uint8Array): Promise<boolean> {
    if (!expected?.length) return false;
    const auth = dc.auth;
    if (!auth) return false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>(resolve => {
      timeout = setTimeout(() => resolve(null), 20_000);
    });
    try {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (dc.auth !== auth) return false;
        const result = await Promise.race([auth.refreshUserInfo(), expired]);
        if (!result || dc.auth !== auth) return false;
        const [user, error] = result;
        const actual = user?.dbConfigRaw;
        if (!error && actual?.length === expected.length &&
            actual.every((byte, i) => byte === expected[i])) return true;
        if (attempt < 19) await new Promise<void>(resolve => setTimeout(resolve, 1000));
      }
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * 关闭并清理资源
   */
  async shutdown(): Promise<void> {
    logger.info("开始关闭DC...");

    // 关闭所有模块
    await this.moduleSystem.shutdownAll();

    // 关闭GRPC服务器
    if (this.grpcServer) {
      this.grpcServer.stop();
      logger.info("GRPC服务器已停止");
    }

    // 关闭libp2p连接
    if (this.dcNodeClient && this.dcNodeClient.libp2p) {
      await this.dcNodeClient.libp2p.stop();
      logger.info("libp2p连接已关闭");
    }

    this.initialized = false;
    logger.info("DC已成功关闭");
  }

  /**
   * 退出并清理资源
   */
  async exit() {
    this.userInfo = null;
    this.accountInfo = {} as AccountInfo;
    this.AccountBackupDc = {}; // 清理账号备份连接信息
    this.publicKey = undefined; // 清理公钥
    this.dbThreadId = ""; // 清理数据库ID
    this.ethAddress = ""; // 清理以太坊地址

    // 清空iframe的私钥公钥
    if (this.auth) {
      await this.auth.exitLogin();
    }
    logger.info("DC已退出并清理资源");
  }

  /**
   * 签名方法
   * @param payload 需要签名的数据
   * @returns 签名结果
   */
  sign = async (payload: Uint8Array): Promise<Uint8Array> => {
    if (!this.auth) {
      return new Uint8Array();
    }
    return this.auth.signWith(payload);
  };

  setPublicKey(publicKey: Ed25519PubKey) {
    this.publicKey = publicKey;
  }

  /**
   * 获取公钥
   * @returns 公钥对象
   */
  getPublicKey(): Ed25519PubKey {
    if (this.publicKey) {
      return this.publicKey;
    }
    throw new Error("公钥未初始化");
  }

  /**
   * 获取原始公钥数据
   * @returns 原始公钥字节数据
   */
  getPubkeyRaw(): Uint8Array {
    if (this.publicKey) {
      return this.publicKey.raw;
    }
    throw new Error("公钥未初始化");
  }

  /**
   * 提供清除浏览器缓存接口
   * 主要用于调试和重置数据环境，调用会清理 LocalStorage, SessionStorage 以及所有的 IndexedDB 和 CacheStorage
   */
  async clearBrowserCache(): Promise<void> {
    try {
      // 0. 尝试优雅停机并主动关闭资源，防止 IndexedDB 删除时被底层 P2P 节点和 DB 游标锁定导致死锁
      if (this.dbManager && typeof this.dbManager.close === "function") {
        try {
          await this.dbManager.close();
          logger.info("已成功关闭 dbManager 数据库连接");
        } catch (e) {
          logger.warn("关闭 dbManager 数据库连接时遇到异常:", e);
        }
      }

      if (this.grpcServer && typeof this.grpcServer.stop === "function") {
        try {
          this.grpcServer.stop();
          logger.info("已停止 grpcServer 监听");
        } catch (e) {
          logger.warn("停止 grpcServer 时释放失败:", e);
        }
      }

      if (this.dcNodeClient && typeof this.dcNodeClient.stop === "function") {
        try {
          await this.dcNodeClient.stop();
          logger.info("已成功停止 dcNodeClient(Helia) 底层节点，释放系统锁");
        } catch (e) {
          logger.warn("停止 dcNodeClient 时遇到异常:", e);
        }
      }

      // 1. 清除所有的 Storage 缓存（已兼容多端）
      const globalObj =
        typeof globalThis !== "undefined"
          ? globalThis
          : ((typeof window !== "undefined" ? window : global) as any);

      if (typeof window !== "undefined") {
        if (
          window.localStorage &&
          typeof window.localStorage.clear === "function"
        ) {
          try {
            window.localStorage.clear();
          } catch (e) {}
        }
        if (
          window.sessionStorage &&
          typeof window.sessionStorage.clear === "function"
        ) {
          try {
            window.sessionStorage.clear();
          } catch (e) {}
        }
      }

      // 兼容环境：微信小程序 / Taro 等
      if (
        globalObj &&
        globalObj.wx &&
        typeof globalObj.wx.clearStorageSync === "function"
      ) {
        try {
          globalObj.wx.clearStorageSync();
        } catch (e) {}
      }
      // 兼容环境：UniApp 等
      if (
        globalObj &&
        globalObj.uni &&
        typeof globalObj.uni.clearStorageSync === "function"
      ) {
        try {
          globalObj.uni.clearStorageSync();
        } catch (e) {}
      }

      // 2. 清除所有的 IndexedDB (将原生回调事件包装成 Promise 实现优雅的串行等待)
      if (typeof window !== "undefined" && window.indexedDB) {
        if (typeof window.indexedDB.databases === "function") {
          try {
            const dbs = await window.indexedDB.databases();
            const deletePromises = dbs.map((db) => {
              return new Promise<void>((resolve) => {
                if (!db.name) {
                  resolve();
                  return;
                }
                try {
                  const req = window.indexedDB.deleteDatabase(db.name);
                  req.onsuccess = () => resolve();
                  req.onerror = () => {
                    logger.error(`删除 IndexedDB: ${db.name} 失败`);
                    resolve();
                  };
                  req.onblocked = () => {
                    logger.warn(
                      `请注意：有其他标签页或连接正在占用数据库: ${db.name}`,
                    );
                    resolve();
                  };
                } catch (e) {
                  logger.error(`同步删除 IndexedDB ${db.name} 时报错:`, e);
                  resolve();
                }
              });
            });
            await Promise.allSettled(deletePromises);
          } catch (listErr) {
            logger.warn("获取或清除 IndexedDB 列表时发生全局异常:", listErr);
          }
        } else {
          logger.warn(
            "当前浏览器不支持获取所有 IndexedDB 列表 (indexedDB.databases API)，无法一键清空",
          );
        }
      }

      // 3. 清除当前域下的所有 Service Worker Caches 缓存（如果存在缓存的音频头像配置等）
      if (typeof window !== "undefined" && window.caches) {
        try {
          const cacheKeys = await window.caches.keys();
          const cacheDeletePromises = cacheKeys.map((key) =>
            window.caches.delete(key),
          );
          await Promise.allSettled(cacheDeletePromises);
        } catch (e) {
          logger.warn("清空 Service Worker Cache API 时遇到异常:", e);
        }
      }

      // 4. 清除并注销挂载的 ServiceWorker 拦截器 (避免旧版 SW 在后台驻留继续污染)
      if (typeof navigator !== "undefined" && navigator.serviceWorker) {
        try {
          const registrations =
            await navigator.serviceWorker.getRegistrations();
          for (const registration of registrations) {
            await registration.unregister();
          }
          logger.info("已成功注销所有后台 Service Worker 注册");
        } catch (e) {
          logger.warn("注销 Service Worker 时失败:", e);
        }
      }

      // 5. 尝试清除浏览器所有的 Cookies，有些遗留验证状态可能存储在这里
      if (typeof document !== "undefined" && document.cookie) {
        try {
          document.cookie.split(";").forEach((c) => {
            document.cookie = c
              .replace(/^ +/, "")
              .replace(
                /=.*/,
                "=;expires=" + new Date().toUTCString() + ";path=/",
              );
          });
          logger.info("已清理浏览器 Cookie");
        } catch (e) {
          logger.warn("清理 Cookie 时报错:", e);
        }
      }

      // 6. 原地解绑可能挂载在内存中的用户账号引用，防止逻辑逃逸
      this.initialized = false;
      this.dbThreadId = "";
      this.ethAddress = "";
      this.AccountBackupDc = {};
      this.connectedDc = {};
      this.userInfo = null;
      this.accountInfo = {} as AccountInfo;
      this.privateKey = null;

      logger.info(
        "浏览器本地所有的环境数据 (Storage/IndexedDB/Caches/SW/Cookie/内存) 已被拔除清空，即将刷新页面重置系统状态...",
      );

      // 7. 立即刷新页面 / 重开小程序栈，让应用强制回到未登录的初始状态
      setTimeout(() => {
        if (
          typeof window !== "undefined" &&
          window.location &&
          typeof window.location.reload === "function"
        ) {
          try {
            window.location.reload();
          } catch (e) {}
        } else {
          // 小程序场景：清理完缓存后抛出一个强提示或让小程序回到主注册页，通常首页路径为 '/pages/index/index' 或 '/'
          if (
            globalObj &&
            globalObj.wx &&
            typeof globalObj.wx.reLaunch === "function"
          ) {
            try {
              globalObj.wx.reLaunch({ url: "/pages/index/index" });
            } catch (e) {} // 微信小程序通用兜底策略
          } else if (
            globalObj &&
            globalObj.uni &&
            typeof globalObj.uni.reLaunch === "function"
          ) {
            try {
              globalObj.uni.reLaunch({ url: "/pages/index/index" });
            } catch (e) {} // UniApp 通用兜底策略
          }
        }
      }, 500); // 给予 500ms 的缓冲期让日志能够正常打印出来
    } catch (error) {
      logger.error("清除浏览器本地存储时发生意外终止:", error);
      throw error;
    }
  }

  setParentPublicKey(parentPublicKey: Ed25519PubKey) {
    this.parentPublicKey = parentPublicKey;
  }
  setPrivateKey(appPrivateKey: Ed25519PrivKey | null) {
    this.privateKey = appPrivateKey;
    this.publicKey = appPrivateKey?.publicKey ?? undefined;
  }
  /**
   * 创建DC客户端
   * @param nodeAddr 节点地址
   * @returns DC客户端
   */
  private newDcClient = async (nodeAddr: Multiaddr) => {
    if (!nodeAddr) {
      return undefined;
    }

    try {
      const dcClient = new Client(
        this.dcNodeClient.libp2p,
        this.dcNodeClient.blockstore,
        nodeAddr,
        dc_protocol,
      );
      return dcClient;
    } catch (error) {
      logger.error("创建DC客户端失败:", error);
      throw error;
    }
  };

  /**
   * 检查DC实例是否已初始化
   * @returns 是否已初始化
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * 获取已注册的模块列表
   */
  getRegisteredModules(): string[] {
    return this.moduleSystem.getRegisteredModules();
  }

  /**
   * 获取指定模块
   * @param moduleName 模块名称
   * @returns 模块实例
   */
  getModule<T extends DCModule>(moduleName: string): T | null {
    try {
      this.assertInitialized();
      const module = this.moduleSystem.getModule<T>(moduleName);
      if (!module) {
        throw new Error(`模块 ${moduleName} 不存在或未注册`);
      }
      return module;
    } catch (error) {
      return null;
    }
  }

  /**
   * 断言DC已初始化
   * @throws 如果DC未初始化则抛出错误
   */
  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error("DC未初始化，请先调用init()方法");
    }
  }

  // ========== 便捷访问核心模块的方法 ==========

  /**
   * 获取文件模块
   * @returns 文件模块实例
   */
  get file() {
    return this.getModule<FileModule>(CoreModuleName.FILE);
  }

  /**
   * 获取 RTC 模块
   * @returns RTC 模块实例
   */
  get rtc() {
    return this.getModule<RTCModule>(CoreModuleName.RTC);
  }

  /**
   * 获取 RTM 模块
   * @returns RTM 模块实例
   */
  get rtm() {
    return this.getModule<RTMModule>(CoreModuleName.RTM);
  }

  /**
   * 获取 Whiteboard 模块
   * @returns Whiteboard 模块实例
   */
  get whiteboard() {
    return this.getModule<WhiteboardModule>(CoreModuleName.WHITEBOARD);
  }

  /**
   * 获取支付模块
   * @returns 支付模块实例
   */
  get pay() {
    return this.getModule<PayModule>(CoreModuleName.PAY);
  }

  /**
   * 获取认证模块
   * @returns 认证模块实例
   */
  get auth() {
    return this.getModule<AuthModule>(CoreModuleName.AUTH);
  }

  /**
   * 获取评论模块
   * @returns 评论模块实例
   */
  get comment() {
    return this.getModule<CommentModule>(CoreModuleName.COMMENT);
  }

  /**
   * 获取数据库模块
   * @returns 数据库模块实例
   */
  get db() {
    return this.getModule<DatabaseModule>(CoreModuleName.DATABASE);
  }

  /**
   * 获取消息模块
   * @returns 消息模块实例
   */
  get message() {
    return this.getModule<MessageModule>(CoreModuleName.MESSAGE);
  }

  /**
   * 获取键值存储模块
   * @returns 键值存储模块实例
   */
  get keyValue() {
    return this.getModule<KeyValueModule>(CoreModuleName.KEYVALUE);
  }

  /**
   * client
   * @returns 客户端实例
   */
  get client() {
    return this.getModule<ClientModule>(CoreModuleName.CLIENT);
  }

  /**
   * 缓存模块
   * @returns 缓存模块实例
   */
  get cache() {
    return this.getModule<CacheModule>(CoreModuleName.CACHE);
  }

  /**
   * AI代理模块
   * @returns AI代理模块实例
   */
  get aiproxy() {
    return this.getModule<AIProxyModule>(CoreModuleName.AIPROXY);
  }

  /**
   * 工具模块
   * @returns 工具模块实例
   */
  get util() {
    return this.getModule<UtilModule>(CoreModuleName.UTIL);
  }

  get libp2p() {
    return this.dcNodeClient.libp2p;
  }
}
