import { Ed25519PrivKey, Ed25519PubKey } from "../common/dc-key/ed25519";
import type {
  DCConnectInfo,
  APPInfo,
  AccountInfo,
  Account,
} from "../common/types/types";
import type { Helia } from "helia";
import { Libp2p } from "@libp2p/interface";
import { ChainUtil } from "../common/chain";
import { DcUtil } from "../common/dcutil";
import { DBManager } from "../implements/threaddb/dbmanager";
import { DCGrpcServer } from "../implements/threaddb/net/grpcserver";

/**
 * 核心系统上下文接口
 * 定义所有模块可以访问的核心系统组件
 */
export interface DCContext {
  // 核心基础设施
  dcNodeClient: Helia;
  dcChain: ChainUtil;
  dcutil: DcUtil;

  swInited: boolean;

  // 连接信息
  connectedDc: DCConnectInfo;
  // 账号信息备份连接信息
  AccountBackupDc: DCConnectInfo;

  // 应用信息
  appInfo: APPInfo;

  // 当前登录的账户信息
  accountInfo: AccountInfo;
  // 当前登录的用户信息
  userInfo: Account | null;

  // 数据库管理器
  dbManager?: DBManager;
  // 当前会话的数据库，存储到期后清空，避免沿用其他账号的数据库。
  dbThreadId: string;

  // 身份相关
  publicKey: Ed25519PubKey | undefined;
  privateKey: Ed25519PrivKey | undefined | null;

  // 父账号公钥
  parentPublicKey: Ed25519PubKey | undefined | null;

  // 以太坊格式的公钥,16进制字符串
  ethAddress: string | undefined;

  grpcServer: DCGrpcServer;

  // 核心功能
  sign(payload: Uint8Array): Promise<Uint8Array>;
  getPubkeyRaw(): Uint8Array;
  getPublicKey(): Ed25519PubKey;
  
  /**
   * 清除浏览器本地存储和缓存数据 (localStorage, IndexedDB 等)
   * 方便在遇到问题时进行数据重置
   */
  clearBrowserCache(): Promise<void>;
}
