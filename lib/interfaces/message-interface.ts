import { dcnet } from "../../lib/proto/dcnet_proto";
import type { DirectMessageHandler } from '../implements/message/direct';

/**
 * 消息操作接口
 * 提供用户消息盒子的收发功能
 */
export interface IMessageOperations {
  /** Online DC/libp2p direct messages; no user message box or offline fallback. */
  sendDirectMessage(target: string, topic: string, message: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<void>;
  /** DHT discovery is untrusted; validate a wallet signature and chain ownership after discovery. */
  announceDirectIdentity(identity: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<() => void>;
  findDirectIdentity(identity: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<Array<{ peerId: string; addresses: string[] }>>;
  onDirectMessage(topic: string, handler: DirectMessageHandler): () => void;
  /** Stable DC node public key for local direct addressing (not the wallet key). */
  getDirectPublicKey(): string;
  resolveDirectPeerId(publicKey: string): string;
  getDirectPeerId(): string;
  getDirectAddresses(): string[];
  /** Verify sender signature/receiver/app and decrypt one fetched mailbox item. */
  decodeUserBoxMessage(value: dcnet.pb.IUserMsg): Promise<{ sender: string; message: string; id: string }>;
  /**
   * 发送消息到用户消息盒子
   * @param receiver 接收者的公钥或账号标识
   * @param msg 消息内容
   * @returns 发送结果，包含消息ID和时间戳
   */
  sendMsgToUserBox(receiver: string, msg: string, recipientAppId?: string): Promise<[number | null, Error | null]>;

  /**
   * 从用户消息盒子获取消息
   * @param limit 可选，限制返回消息的最大数量，默认由系统决定
   * @returns 消息列表，按时间顺序排列
   */
  getMsgFromUserBox(limit?: number): Promise<[dcnet.pb.IUserMsg[] | null, Error | null]>;
}
