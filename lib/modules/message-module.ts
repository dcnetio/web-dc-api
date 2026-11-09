// modules/message-module.ts
// 消息功能模块

import { IMessageOperations } from "../interfaces/message-interface";
import { DCContext } from "../../lib/interfaces/DCContext";
import { DCModule, CoreModuleName } from "../common/module-system";
import { MessageManager } from "../implements/message/manager";
import { createLogger } from "../util/logger";
import { dcnet } from "../../lib/proto/dcnet_proto";
import { DirectMessageClient, type DirectMessageHandler } from '../implements/message/direct';
import { Ed25519PubKey } from '../common/dc-key/ed25519';
import { uint32ToLittleEndianBytes } from '../util/utils';

const logger = createLogger('MessageModule');

/**
 * 消息模块
 * 提供消息收发功能
 */
export class MessageModule implements DCModule, IMessageOperations {
  readonly moduleName = CoreModuleName.MESSAGE;
  private context!: DCContext;
  private messageManager!: MessageManager;
  private initialized: boolean = false;
  private direct!: DirectMessageClient;
  
  /**
   * 初始化消息模块
   * @param context DC上下文
   * @returns 是否初始化成功
   */
  async initialize(context: DCContext): Promise<boolean> {
    try {
      this.context = context;
      this.direct = new DirectMessageClient(context.dcNodeClient.libp2p);
      await this.direct.start();
      this.messageManager = new MessageManager(
        context.dcutil,
        context.dcChain,
        context
      );
      this.initialized = true;
      return true;
    } catch (error) {
      logger.error("消息模块初始化失败:", error);
      return false;
    }
  }
  
  /**
   * 关闭消息模块
   */
  async shutdown(): Promise<void> {
    this.initialized = false;
    await this.direct?.close();
  }

  sendDirectMessage(target: string, topic: string, message: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
    this.assertInitialized();
    return this.direct.send(target, topic, message, options);
  }

  announceDirectIdentity(identity: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<() => void> {
    this.assertInitialized();
    return this.direct.announceIdentity(identity, options);
  }

  findDirectIdentity(identity: string, options?: { signal?: AbortSignal; timeoutMs?: number }) {
    this.assertInitialized();
    return this.direct.findIdentity(identity, options);
  }

  onDirectMessage(topic: string, handler: DirectMessageHandler): () => void {
    this.assertInitialized();
    return this.direct.on(topic, handler);
  }

  getDirectPublicKey(): string { this.assertInitialized(); return this.direct.getPublicKey(); }
  resolveDirectPeerId(publicKey: string): string { this.assertInitialized(); return this.direct.resolvePeerId(publicKey); }
  getDirectPeerId(): string { this.assertInitialized(); return this.direct.getPeerId(); }
  getDirectAddresses(): string[] { this.assertInitialized(); return this.direct.getAddresses(); }

  async decodeUserBoxMessage(value: dcnet.pb.IUserMsg): Promise<{ sender: string; message: string; id: string }> {
    this.assertInitialized();
    // fromObject also decodes base64 bytes returned by protobuf toJSON().
    const msg = dcnet.pb.UserMsg.fromObject(value);
    const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const sender = decode(msg.senderPubkey);
    if (decode(msg.receiverPubkey) !== this.context.getPublicKey().string() || decode(msg.appId) !== this.context.appInfo.appId) throw new Error('Mailbox receiver or application mismatch');
    const signed = new Uint8Array([...msg.messageId, ...msg.receiverPubkey, ...msg.appId, ...uint32ToLittleEndianBytes(msg.blockheight), ...msg.encryptMsg]);
    if (!Ed25519PubKey.edPubkeyFromStr(sender).verify(signed, msg.signature)) throw new Error('Invalid mailbox sender signature');
    const walletAuth = (this.context as DCContext & { auth?: { decrypt(payload: Uint8Array): Promise<[Uint8Array | null, Error | null]> } }).auth;
    let plaintext: Uint8Array;
    if (this.context.privateKey) plaintext = await this.context.privateKey.decrypt(msg.encryptMsg);
    else {
      if (!this.context.userInfo || !walletAuth) throw new Error('Mailbox requires a logged-in identity');
      const [decoded, error] = await walletAuth.decrypt(msg.encryptMsg);
      if (error || !decoded) throw error || new Error('Mailbox decryption failed');
      plaintext = decoded;
    }
    return { sender, message: decode(plaintext), id: decode(msg.messageId) };
  }
  
  /**
   * 发送消息到用户消息盒子
   * @param receiver 接收者
   * @param msg 消息内容
   * @returns 发送结果
   */
  async sendMsgToUserBox(receiver: string, msg: string, recipientAppId?: string): Promise<[number | null, Error | null]> {
   
    
    try {
       this.assertInitialized();
      const res = await this.messageManager.sendMsgToUserBox(
        recipientAppId ?? this.context.appInfo?.appId ?? "",
        receiver,
        msg
      );
      
      logger.info(`发送消息到用户 ${receiver} 成功`);
      return res;
    } catch (error) {
      logger.error(`发送消息到用户 ${receiver} 失败:`, error);
      return [null, error as Error];
    }
  }
  
  /**
   * 从用户消息盒子获取消息
   * @param limit 限制数量
   * @returns 消息列表
   */
  async getMsgFromUserBox(limit?: number): Promise<[dcnet.pb.IUserMsg[] | null, Error | null]> {
  
    
    try {
      this.assertInitialized();
      const res = await this.messageManager.getMsgFromUserBox(
        this.context.appInfo?.appId || "",
        limit
      );
      
      logger.info("获取用户消息成功");
      return res;
    } catch (error) {
      logger.error("获取用户消息失败:", error);
      return [null, error as Error];
    }
  }
  
  /**
   * 断言模块已初始化
   */
  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error("消息模块未初始化");
    }
  }
}
