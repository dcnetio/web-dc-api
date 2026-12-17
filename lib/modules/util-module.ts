
import { IUtilOperations } from '../interfaces/util-interface';
import { SymmetricKey,Key as  ThreadKey } from '../implements/threaddb/common/key';
import { CoreModuleName } from '../common/module-system';
import { DCContext, IFileOperations } from '../interfaces';
import { createLogger } from '../util/logger';
import { UtilManager } from '../../lib/implements/util/manager';
import { IAppInfo } from '../../lib/common/types/types';
import { AppError, Errors } from '../common/error';
import { walletAddress } from '../common/wallet-address';
import { handleIpfsRequest } from '../common/service-worker';
const logger = createLogger("UtilModule");
export class UtilModule implements IUtilOperations {
    readonly moduleName = CoreModuleName.UTIL;
    private initialized: boolean = false;
    private context!: DCContext;
    private utilManager!: UtilManager;
    private dcChain!: DCContext['dcChain'];
   
     
      /**
       * 初始化工具模块
       * @param context DC上下文
       * @returns 是否初始化成功
       */
     async initialize(context: DCContext): Promise<boolean> {
         try {
              this.context = context;
              this.utilManager = new UtilManager(
                context
              );
              this.initialized = true;
              return true;
            } catch (error) {
              logger.error("工具模块初始化失败:", error);
              return false;
            }

      }
    /**
     * 创建对称密钥
     * @returns 对称密钥
     */
    createSymmetricKey(): SymmetricKey {
        return SymmetricKey.new();
    }

    /**
     * 创建threaddb密钥
     * @returns 线程密钥
     */
    createThreadKey(): ThreadKey {
        // 生成一个新的密钥，包含两个对称密钥
        return  new ThreadKey(SymmetricKey.new(),SymmetricKey.new()); 
    }


  async registerAppId(appId: string): Promise<[boolean | null, Error | null]> {
    return this.writeAppInfo(appId, "", "", true);
  }

  async setAppInfo(appId: string, fid = "", domain: string, owner?: string, rewarder?: string): Promise<[boolean | null, Error | null]> {
    return this.writeAppInfo(appId, fid, domain, false, owner, rewarder);
  }

  private async writeAppInfo(
    appId: string, fid: string, domain: string, createOnly: boolean,
    owner?: string, rewarder?: string,
  ): Promise<[boolean | null, Error | null]> {
    if (!this.initialized) return [null, new Error("UtilModule not initialized")];
    try {
      if (!appId) throw new Error("appId is required");
      const { publicKey, ethAddress } = this.context;
      if (!publicKey) throw Errors.NO_USER_INFO;
      const address = walletAddress(ethAddress);
      const recipient = rewarder ? walletAddress(rewarder) : address;
      if (!address || !recipient) throw Errors.INVALID_WALLET_ADDRESS;
      const ownerKey = owner && owner.length >= 10 ? owner : publicKey.string();

      const [app, error] = await this.getAppInfo(appId);
      if (publicKey !== this.context.publicKey || ethAddress !== this.context.ethAddress) {
        throw Errors.NO_USER_INFO;
      }
      if (error && !(error instanceof AppError && error.code === "APP_NOT_FOUND")) {
        if (createOnly && !(error instanceof AppError)) {
          throw new AppError("APP_LOOKUP_FAILED", error.message);
        }
        throw error;
      }
      if (app) {
        if (createOnly) throw Errors.APP_ID_EXISTS;
        if (app.owner === ownerKey && app.rewarder === recipient && app.domain === domain && app.fid === fid) {
          return [true, null];
        }
      } else if (!error) {
        throw new AppError("APP_LOOKUP_FAILED", "empty app lookup response");
      }
      await this.utilManager.setAppInfo(appId, domain, ownerKey, recipient, fid);
      return [true, null];
    } catch (error) {
      return [null, error instanceof Error ? error : new Error(String(error))];
    }
  }

    /**
   * 获取应用信息
   * @param appId 应用ID
   * @returns 应用信息
   * */
  async  getAppInfo(appId: string): Promise<[IAppInfo|null, Error | null]> {
    if (!this.initialized) {
      return [null, new Error("UtilModule not initialized")];
    }
    try {
      const appInfo = await this.utilManager.getAppInfo(appId);
      return [appInfo, null];
    } catch (error) {
      return [null, error as Error];
    }
  };
      
  /**
   * 关闭消息模块
   */
  async shutdown(): Promise<void> {
    this.initialized = false;
  }


   /**
       * 处理IPFS请求
       * @param data 请求数据
       * @param port 消息端口
       * @param fileOps 文件操作对象
       */
  async handleIpfsRequest(
        data: { id: string, pathname: string, range?: string }, 
        port: MessagePort, 
        fileOps?: IFileOperations
      ): Promise<void>{
        if (!this.initialized) {
          return;
        }
        try {
          await handleIpfsRequest(data, port, fileOps);
        } catch (error) {
          logger.error("页面处理IPFS请求失败:", error);
        }
      }
  
}