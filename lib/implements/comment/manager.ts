import {
  APPInfo,
  DCConnectInfo,
  ThemeAuthInfo,
  ThemeComment,
  ThemeObj,
} from "../../common/types/types";
import type { Helia } from "helia";
import { ChainUtil } from "../../common/chain";
import { base32 } from "multiformats/bases/base32";

import { DcUtil } from "../../common/dcutil";
import type { Client } from "../../common/dcapi";
import { extractPeerIdFromMultiaddr } from "../../common/dc-key/keyManager";
import { Multiaddr } from "@multiformats/multiaddr";
import { CommentClient } from "./client";
import {
  getPeerIdString,
  parseUint32,
  sha256,
  uint8ArrayToHex,
  uint32ToLittleEndianBytes,
} from "../../util/utils";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";
import { BrowserLineReader, readLine } from "../../util/BrowserLineReader";
import { dcnet } from "../../proto/dcnet_proto";
import { DCContext } from "../../../lib/interfaces/DCContext";
import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import { Ed25519PrivKey, Ed25519PubKey } from "../../common/dc-key/ed25519";
import { CommentType, Direction } from "../../common/define";
import { Libp2p } from "@libp2p/interface";
import { createAbortController } from "../../common/abort";

// 创建一个可以取消的信号
const controller = createAbortController();
const { signal } = controller;

// 错误定义
export class CommentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommentError";
  }
}
export const Errors = {
  ErrNoDcPeerConnected: new CommentError("no dc peer connected"),
  ErrNodeAddrIsNull: new CommentError("nodeAddr is null"),
  ErrNoFileChose: new CommentError("no file choose"),
  ErrNoPeerIdIsNull: new CommentError("peerId is null"),
  ErrAddThemeObj: new CommentError("add theme obj error"),
  ErrDeleteThemeObj: new CommentError("delete theme obj error"),
  ErrPublishCommentToTheme: new CommentError("publish comment error"),
  // 评论空间没有配置
  ErrCommentSpaceNotConfig: new CommentError("comment space not config"),
  // 评论数据同步中
  ErrCommentDataSync: new CommentError("comment data sync"),
  // publickey is null
  ErrPublicKeyIsNull: new CommentError("publickey is null"),
  ErrCommentKeyInvalid: new CommentError("comment key invalid"),
  // appId 对应的私钥无效或无法解析
  ErrAppPrivateKeyInvalid: new CommentError("invalid app private key"),
};

export class CommentManager {
  dc: DcUtil;
  connectedDc: DCConnectInfo = {};
  dcNodeClient: Helia<Libp2p>;
  chainUtil: ChainUtil;
  context: DCContext;
  constructor(context: DCContext) {
    this.dc = context.dcutil;
    this.connectedDc = context.connectedDc;
    this.dcNodeClient = context.dcNodeClient;
    this.chainUtil = context.dcChain;
    this.context = context;
  }

  // 配置或增加用户自身的评论空间 0:成功  1:失败
  async addUserOffChainSpace(
    vaccount?: string,
  ): Promise<[boolean | null, Error | null]> {
    try {
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.AccountBackupDc?.nodeAddr) {
        return [null, Errors.ErrNodeAddrIsNull];
      }
      const peerAddr = this.context.AccountBackupDc.nodeAddr;
      const peerId = await extractPeerIdFromMultiaddr(peerAddr);

      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue: Uint8Array = uint32ToLittleEndianBytes(
        blockHeight ? blockHeight : 0,
      );
      const peerIdValue: Uint8Array = new TextEncoder().encode(
        peerId.toString(),
      );

      // 将 hValue 和 peerIdValue 连接起来
      const preSign = new Uint8Array(peerIdValue.length + hValue.length);
      preSign.set(peerIdValue, 0);
      preSign.set(hValue, peerIdValue.length);
      const signature = await this.context.sign(preSign);
      const userPubkey = this.context.getPublicKey();

      const commentClient = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );
      const res = await commentClient.addUserOffChainSpace(
        userPubkey.string(),
        blockHeight || 0,
        peerId.toString(),
        signature,
        vaccount,
      );
      return [true, null];
    } catch (err) {
      console.warn("AddUserOffChainSpace error:", err);
      throw err;
    }
  }

  async addThemeObj(
    appId: string,
    theme: string,
    openFlag: number,
    commentSpace: number,
    vaccount?: string,
  ): Promise<[number | null, Error | null]> {
    try {
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (this.context.AccountBackupDc.client.token == "") {
        await this.context.AccountBackupDc.client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue: Uint8Array = uint32ToLittleEndianBytes(
        blockHeight ? blockHeight : 0,
      );
      const spaceValue: Uint8Array = uint32ToLittleEndianBytes(commentSpace);
      const statusValue: Uint8Array = uint32ToLittleEndianBytes(openFlag);

      const themeValue: Uint8Array = new TextEncoder().encode(theme);
      const appIdValue: Uint8Array = new TextEncoder().encode(appId);
      const preSign = new Uint8Array([
        ...themeValue,
        ...appIdValue,
        ...hValue,
        ...spaceValue,
        ...statusValue,
      ]);
      const signature = await this.context.sign(preSign);
      const userPubkey = this.context.getPublicKey().string();
      const commentClient = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );
      let res = await commentClient.addThemeObj(
        appId,
        theme,
        blockHeight || 0,
        commentSpace,
        userPubkey,
        openFlag,
        signature,
        vaccount,
      );
      // res 0:成功 1:评论空间没有配置 2:评论空间不足 3:评论数据同步中
      if (res === 0) {
        return [res, null];
      }
      // if(res === 1){
      //   // 评论空间没有配置
      //   return [null, Errors.ErrCommentSpaceNotConfig];
      // }
      if (res == 1 || res === 2) {
        // 添加空间
        await this.addUserOffChainSpace(vaccount);
        // 继续调用
        res = await commentClient.addThemeObj(
          appId,
          theme,
          blockHeight || 0,
          commentSpace,
          userPubkey,
          openFlag,
          signature,
          vaccount,
        );
        if (res === 0) {
          return [res, null];
        }
      }
      if (res === 3) {
        // 评论数据同步中
        return [null, Errors.ErrCommentDataSync];
      }
      return [null, Errors.ErrAddThemeObj];
    } catch (err) {
      throw err;
    }
  }

  async deleteThemeObj(
    appId: string,
    theme: string,
  ): Promise<[number | null, Error | null]> {
    try {
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (this.context.AccountBackupDc.client.token == "") {
        await this.context.AccountBackupDc.client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue: Uint8Array = uint32ToLittleEndianBytes(
        blockHeight ? blockHeight : 0,
      );

      const themeValue: Uint8Array = new TextEncoder().encode(theme);
      const appIdValue: Uint8Array = new TextEncoder().encode(appId);
      const preSign = new Uint8Array([...themeValue, ...appIdValue, ...hValue]);
      const signature = await this.context.sign(preSign);
      const userPubkey = this.context.getPublicKey();
      const commentClient = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );
      let res = await commentClient.deleteThemeObj(
        appId,
        theme,
        blockHeight || 0,
        userPubkey.string(),
        signature,
      );
      // res 0:成功 1:评论空间没有配置 2:评论空间不足 3:评论数据同步中
      if (res === 0) {
        return [res, null];
      }
      // if(res === 1){
      //   // 评论空间没有配置
      //   return [null, Errors.ErrCommentSpaceNotConfig];
      // }
      if (res == 1 || res === 2) {
        // 添加空间
        await this.addUserOffChainSpace();
        // 继续调用
        res = await commentClient.deleteThemeObj(
          appId,
          theme,
          blockHeight || 0,
          userPubkey.string(),
          signature,
        );
        if (res === 0) {
          return [res, null];
        }
      }
      if (res === 3) {
        // 评论数据同步中
        return [null, Errors.ErrCommentDataSync];
      }
      return [null, Errors.ErrDeleteThemeObj];
    } catch (err) {
      console.warn("deleteThemeObj error:", err);
      throw err;
    }
  }

  async isThemeExist(
    appId: string,
    theme: string,
    themeAuthor: string,
    signal?: AbortSignal,
  ): Promise<[boolean | null, Error | null]> {
    let clients: any[] = [];
    try {
      if (signal?.aborted) {
        const reason = signal.reason;
        return [
          null,
          reason instanceof Error ? reason : new Error("Operation aborted"),
        ];
      }
      if (!this.connectedDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }

      let isFetchingOthersTheme = false;
      if (this.context.publicKey) {
        isFetchingOthersTheme = themeAuthor != this.context.publicKey.string();
      } else {
        isFetchingOthersTheme = true;
      }

      if (!this.context.AccountBackupDc?.client || isFetchingOthersTheme) {
        const authorPublicKey: Ed25519PubKey =
          Ed25519PubKey.edPubkeyFromStr(themeAuthor);
        const allClients = await this.dc.connectToUserAllDcPeers(
          authorPublicKey.raw,
          signal,
        );
        if (allClients && allClients.length > 0) {
          clients = allClients;
        } else {
          return [null, Errors.ErrNoPeerIdIsNull];
        }
      } else {
        const allClients = await this.dc.connectToUserAllDcPeers(
          this.context.publicKey!.raw,
          signal,
        );
        if (allClients && allClients.length > 0) {
          clients = allClients;
        } else if (this.context.AccountBackupDc?.client) {
          clients = [this.context.AccountBackupDc.client];
        } else {
          return [null, Errors.ErrNoPeerIdIsNull];
        }
      }

      let lastError: Error | null = null;
      for (const client of clients) {
        if (signal?.aborted) {
          const reason = signal.reason;
          return [
            null,
            reason instanceof Error ? reason : new Error("Operation aborted"),
          ];
        }
        if (!client || !client.peerAddr) continue;
        try {
          if (client.token == "" && this.context.publicKey) {
            await client.GetToken(
              appId,
              this.context.publicKey.string(),
              this.context.sign,
              undefined,
              signal,
            );
          }
          const commentClient = new CommentClient(
            client,
            this.dcNodeClient,
            this.context,
          );
          const res = await commentClient.isThemeExist(
            appId,
            theme,
            themeAuthor,
            signal,
          );
          return [res, null];
        } catch (e: any) {
          lastError = e instanceof Error ? e : new Error(String(e));
          if (signal?.aborted) {
            return [null, lastError];
          }
        }
      }
      return [null, lastError || new Error("ErrConnectToAccountPeersFail")];
    } catch (err) {
      return [null, err as Error];
    }
  }

  async getUserOffChainUsedInfo(
    vaccount: string = "",
  ): Promise<[dcnet.pb.GetUserOffChainUsedInfoReply | null, Error | null]> {
    try {
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.AccountBackupDc?.nodeAddr) {
        return [null, Errors.ErrNodeAddrIsNull];
      }
      const commentClient = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );
      const res = await commentClient.getUserOffChainUsedInfo(vaccount);
      return [res, null];
    } catch (err) {
      return [null, err instanceof Error ? err : new Error(String(err))];
    }
  }

  /**
   * 根据 appId 查询该应用账号的链下资源使用信息
   *
   * 实现方式参考 MessageManager.sendMsgToUserBox：
   * 1. 使用调用方传入的 appId 对应账号私钥（由前端解密助记词后派生）；
   * 2. 以该账号公钥重新连接其所属 DC 节点；
   * 3. 使用该 appId + 账号私钥获取 token；
   * 4. 用该私钥构造新的 context 并创建 CommentClient，调用 getUserOffChainUsedInfo。
   *
   * @param appId 应用ID
   * @param privateKey 该 appId 账号的私钥，支持 Ed25519PrivKey 对象或其 base32/hex 字符串
   * @param vaccount 可选，关联的虚拟账号
   * @returns [链下资源使用信息, 错误信息]
   */
  async getUserOffChainUsedInfoByAppId(
    appId: string,
    privateKey: string | Ed25519PrivKey,
    vaccount: string = "",
  ): Promise<[dcnet.pb.GetUserOffChainUsedInfoReply | null, Error | null]> {
    try {
      const targetAppId = (appId || "").trim();
      if (!targetAppId) {
        return [null, new CommentError("appId is empty")];
      }
      const { client, context } = await this.prepareAppAccount(
        targetAppId,
        privateKey,
      );
      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        context,
      );
      const res = await commentClient.getUserOffChainUsedInfo(vaccount);
      return [res, null];
    } catch (err) {
      console.warn("GetUserOffChainUsedInfoByAppId error:", err);
      return [null, err as Error];
    }
  }

  /**
   * 按 appId 为该应用账号添加链下评论空间（每次分配 50MB）
   * 参考 addUserOffChainSpace，但使用 appId 对应账号的私钥连接节点、获取 token 并签名
   *
   * @param appId 应用ID
   * @param privateKey 该 appId 账号的私钥，支持 Ed25519PrivKey 对象或其 base32/hex 字符串
   * @param vaccount 可选，关联的虚拟账号
   * @returns [是否成功, 错误信息]
   */
  async addUserOffChainSpaceByAppId(
    appId: string,
    privateKey: string | Ed25519PrivKey,
    vaccount?: string,
  ): Promise<[boolean | null, Error | null]> {
    try {
      const targetAppId = (appId || "").trim();
      if (!targetAppId) {
        return [null, new CommentError("appId is empty")];
      }
      const {
        client,
        context,
        privateKey: appPrivateKey,
        peerId,
      } = await this.prepareAppAccount(targetAppId, privateKey);
      if (!peerId) {
        return [null, Errors.ErrNoPeerIdIsNull];
      }

      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue = uint32ToLittleEndianBytes(blockHeight);
      const peerIdValue = new TextEncoder().encode(peerId);
      const preSign = new Uint8Array([...peerIdValue, ...hValue]);
      const signature = appPrivateKey.sign(preSign);
      const userPubkey = appPrivateKey.publicKey;

      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        context,
      );
      await commentClient.addUserOffChainSpace(
        userPubkey.string(),
        blockHeight,
        peerId,
        signature,
        vaccount,
      );
      return [true, null];
    } catch (err) {
      console.warn("AddUserOffChainSpaceByAppId error:", err);
      return [false, err as Error];
    }
  }

  /**
   * 按 appId 为该应用账号添加链下操作次数
   * 参考 addUserOffChainOpTimes，但使用 appId 对应账号的私钥连接节点、获取 token 并签名
   *
   * @param appId 应用ID
   * @param privateKey 该 appId 账号的私钥，支持 Ed25519PrivKey 对象或其 base32/hex 字符串
   * @param times 操作次数
   * @param vaccount 可选，关联的虚拟账号
   * @returns [是否成功, 错误信息]
   */
  async addUserOffChainOpTimesByAppId(
    appId: string,
    privateKey: string | Ed25519PrivKey,
    times: number,
    vaccount?: string,
  ): Promise<[boolean | null, Error | null]> {
    try {
      const targetAppId = (appId || "").trim();
      if (!targetAppId) {
        return [null, new CommentError("appId is empty")];
      }
      if (!Number.isInteger(times) || times <= 0 || times > 0xffffffff) {
        return [
          null,
          new CommentError("times must be an integer between 1 and 4294967295"),
        ];
      }
      const {
        client,
        context,
        privateKey: appPrivateKey,
        peerId,
      } = await this.prepareAppAccount(targetAppId, privateKey);
      if (!peerId) {
        return [null, Errors.ErrNoPeerIdIsNull];
      }

      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue = uint32ToLittleEndianBytes(blockHeight);
      const tValue = uint32ToLittleEndianBytes(times);
      const peerIdBytes = new TextEncoder().encode(peerId);
      const preSign = new Uint8Array([...peerIdBytes, ...tValue, ...hValue]);
      const signature = appPrivateKey.sign(preSign);
      const userPubkey = appPrivateKey.publicKey;

      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        context,
      );
      const res = await commentClient.addUserOffChainOpTimes(
        userPubkey.string(),
        blockHeight,
        peerId,
        times,
        signature,
        vaccount || "",
      );
      return [res, null];
    } catch (err) {
      console.warn("AddUserOffChainOpTimesByAppId error:", err);
      return [false, err as Error];
    }
  }

  /**
   * 按 appId 为已开通评论的主题增加评论空间
   * 参考 addThemeSpace，但使用 appId 对应账号的私钥连接节点、获取 token 并签名
   *
   * @param appId 应用ID
   * @param privateKey 该 appId 账号的私钥，支持 Ed25519PrivKey 对象或其 base32/hex 字符串
   * @param theme 主题/对象标识符
   * @param addSpace 要增加的空间大小(字节)
   * @returns [操作结果 0:成功 其它:失败, 错误信息]
   */
  async addThemeSpaceByAppId(
    appId: string,
    privateKey: string | Ed25519PrivKey,
    theme: string,
    addSpace: number,
  ): Promise<[number | null, Error | null]> {
    try {
      const targetAppId = (appId || "").trim();
      if (!targetAppId) {
        return [null, new CommentError("appId is empty")];
      }
      const {
        client,
        context,
        privateKey: appPrivateKey,
      } = await this.prepareAppAccount(targetAppId, privateKey);

      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue = uint32ToLittleEndianBytes(blockHeight);
      const spaceValue = uint32ToLittleEndianBytes(addSpace);
      const themeValue = new TextEncoder().encode(theme);
      const appIdValue = new TextEncoder().encode(targetAppId);
      const preSign = new Uint8Array([
        ...themeValue,
        ...appIdValue,
        ...hValue,
        ...spaceValue,
      ]);
      const signature = appPrivateKey.sign(preSign);
      const userPubkey = appPrivateKey.publicKey;

      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        context,
      );
      const res = await commentClient.addThemeSpace(
        targetAppId,
        theme,
        blockHeight,
        addSpace,
        userPubkey.string(),
        signature,
      );
      return [res, null];
    } catch (err) {
      console.warn("AddThemeSpaceByAppId error:", err);
      return [null, err as Error];
    }
  }

  /**
   * 按 appId 与账号私钥准备调用节点所需的连接/token/context
   * 与 MessageManager.sendMsgToUserBox 一致：重新连接该账号所属节点、获取 token，
   * 并用该私钥构造使用该账号身份签名的新 context
   */
  private async prepareAppAccount(
    appId: string,
    privateKey: string | Ed25519PrivKey,
  ): Promise<{
    client: Client;
    context: DCContext;
    privateKey: Ed25519PrivKey;
    peerId: string;
  }> {
    const appPrivateKey = this.parsePrivateKey(privateKey);
    if (!appPrivateKey) {
      throw Errors.ErrAppPrivateKeyInvalid;
    }
    const publicKey = appPrivateKey.publicKey;

    // 连接该 appId 账号所属的 DC 节点
    let client = await this.dc.connectToUserDcPeer(publicKey.raw);
    if (!client) {
      // 与 getMsgFromUserBox 一致：单节点连接失败时尝试该账号的全部节点
      const clients = await this.dc.connectToUserAllDcPeers(publicKey.raw);
      client = clients && clients.length > 0 ? clients[0] : null;
    }
    if (!client) {
      throw Errors.ErrNoDcPeerConnected;
    }

    // 获取 token（使用该 appId + 该账号公钥签名）
    if (!client.token) {
      const token = await client.GetToken(
        appId,
        publicKey.string(),
        async (payload: Uint8Array): Promise<Uint8Array> => {
          return appPrivateKey.sign(payload);
        },
      );
      if (!token) {
        throw new CommentError("get token failed");
      }
    }

    return {
      client,
      context: this.buildAppContext(appId, appPrivateKey),
      privateKey: appPrivateKey,
      peerId: getPeerIdString(client.peerAddr) || "",
    };
  }

  /**
   * 解析私钥：支持 Ed25519PrivKey 对象、base32 字符串（Ed25519PrivKey.string()）与 hex 字符串
   */
  private parsePrivateKey(
    privateKey: string | Ed25519PrivKey,
  ): Ed25519PrivKey | null {
    if (!privateKey) {
      return null;
    }
    if (privateKey instanceof Ed25519PrivKey) {
      return privateKey;
    }
    // 兼容由另一个模块副本（如打包产生的重复副本）创建的 Ed25519PrivKey 实例
    if (
      typeof privateKey === "object" &&
      privateKey !== null &&
      typeof (privateKey as Ed25519PrivKey).sign === "function" &&
      !!((privateKey as Ed25519PrivKey).publicKey as Ed25519PubKey | undefined)
        ?.string
    ) {
      return privateKey as Ed25519PrivKey;
    }
    const keyStr = String(privateKey).trim();
    if (!keyStr) {
      return null;
    }
    try {
      return Ed25519PrivKey.unmarshalString(keyStr);
    } catch {
      try {
        return Ed25519PrivKey.fromString(keyStr.replace(/^0x/, ""));
      } catch {
        return null;
      }
    }
  }

  /**
   * 基于指定 appId 的账号私钥，构造一个使用该账号身份签名的新 context
   * 保留当前上下文的节点/链/工具实例，仅替换 appId 与签名身份
   */
  private buildAppContext(
    appId: string,
    privateKey: Ed25519PrivKey,
  ): DCContext {
    const publicKey = privateKey.publicKey;
    return {
      ...this.context,
      appInfo: { ...(this.context.appInfo || {}), appId } as APPInfo,
      publicKey,
      privateKey,
      sign: async (payload: Uint8Array): Promise<Uint8Array> => {
        return privateKey.sign(payload);
      },
      getPublicKey: () => publicKey,
      getPubkeyRaw: () => publicKey.raw,
    };
  }

  async addUserOffChainOpTimes(
    times: number,
    vaccount: string = "",
  ): Promise<[boolean | null, Error | null]> {
    try {
      // 检查连接
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.AccountBackupDc?.nodeAddr) {
        return [null, Errors.ErrNoDcPeerConnected];
      }

      // 检查公钥
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (this.context.AccountBackupDc.client.token == "") {
        await this.context.AccountBackupDc.client.GetToken(
          this.context.appInfo.appId || "",
          this.context.publicKey.string(),
          this.context.sign,
        );
      }

      // 获取区块链高度
      let blockHeight = (await this.chainUtil.getBlockHeight()) || 0;

      // 准备签名数据
      const hValue = uint32ToLittleEndianBytes(blockHeight);
      const tValue = uint32ToLittleEndianBytes(times);
      const peerId =
        getPeerIdString(this.context.AccountBackupDc?.nodeAddr) || "";
      const peerIdBytes = new TextEncoder().encode(peerId);
      const preSign = new Uint8Array([...peerIdBytes, ...tValue, ...hValue]);

      // 签名
      const signature = await this.context.sign(preSign);
      const userPubkey = this.context.getPublicKey();

      const client = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );

      try {
        // 第一次尝试调用
        const res = await client.addUserOffChainOpTimes(
          userPubkey.string(),
          blockHeight,
          peerId,
          times,
          signature,
          vaccount,
        );
        return [res, null];
      } catch (err: any) {
        return [false, err as Error];
      }
    } catch (err) {
      console.warn("addUserOffChainOpTimes error:", err);
      return [false, err as Error];
    }
  }

  async addThemeSpace(
    appId: string,
    theme: string,
    addSpace: number,
  ): Promise<[number | null, Error | null]> {
    try {
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (this.context.AccountBackupDc.client.token == "") {
        await this.context.AccountBackupDc.client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue: Uint8Array = uint32ToLittleEndianBytes(
        blockHeight ? blockHeight : 0,
      );
      const spaceValue: Uint8Array = uint32ToLittleEndianBytes(addSpace);

      const themeValue: Uint8Array = new TextEncoder().encode(theme);
      const appIdValue: Uint8Array = new TextEncoder().encode(appId);
      const preSign = new Uint8Array([
        ...themeValue,
        ...appIdValue,
        ...hValue,
        ...spaceValue,
      ]);
      const signature = await this.context.sign(preSign);
      const userPubkey = this.context.getPublicKey();
      const commentClient = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );
      const res = await commentClient.addThemeSpace(
        appId,
        theme,
        blockHeight || 0,
        addSpace,
        userPubkey.string(),
        signature,
      );
      return [res, null];
    } catch (err) {
      console.warn("addThemeSpace error:", err);
      throw err;
    }
  }

  async publishCommentToTheme(
    appId: string,
    theme: string,
    themeAuthor: string,
    commentType: number,
    comment: string,
    refercommentkey: string,
    openFlag?: number,
  ): Promise<[string | null, Error | null]> {
    try {
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (this.context.AccountBackupDc.client.token == "") {
        await this.context.AccountBackupDc.client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const hValue: Uint8Array = uint32ToLittleEndianBytes(
        blockHeight ? blockHeight : 0,
      );
      const typeValue: Uint8Array = uint32ToLittleEndianBytes(commentType);

      const commentUint8 = new TextEncoder().encode(comment);
      const commenthash = await sha256(commentUint8);
      const commentCidBase32 = base32.encode(commenthash);

      const themeValue: Uint8Array = new TextEncoder().encode(theme);
      const appIdValue: Uint8Array = new TextEncoder().encode(appId);
      const authValue: Uint8Array = new TextEncoder().encode(themeAuthor);
      const cidValue: Uint8Array = new TextEncoder().encode(commentCidBase32);
      const referValue: Uint8Array = new TextEncoder().encode(refercommentkey);
      const preSign = new Uint8Array([
        ...themeValue,
        ...appIdValue,
        ...authValue,
        ...hValue,
        ...cidValue,
        ...referValue,
        ...typeValue,
      ]);
      const signature = await this.context.sign(preSign);
      const userPubkey = this.context.getPublicKey();
      const commentClient = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );
      let res = await commentClient.publishCommentToTheme(
        appId,
        theme,
        themeAuthor,
        blockHeight || 0,
        userPubkey.string(),
        commentType,
        commentCidBase32,
        comment,
        refercommentkey,
        signature,
        openFlag,
      );
      // res 0:成功 1:评论空间没有配置 2:评论空间不足
      if (res === 0) {
        // 返回服务端实际用于落库的请求高度。再次取链高度可能已经跨块，
        // 会生成一个无法用于回复、删除或精选公开的错误 commentKey。
        const commentKey = `${blockHeight}/${commentCidBase32}`;
        return [commentKey, null];
      }
      // if(res === 1){
      //   // 评论空间没有配置
      //   return [null, Errors.ErrCommentSpaceNotConfig];
      // }
      if (res == 1 || res === 2) {
        // 添加空间
        await this.addUserOffChainSpace();
        // 继续调用
        res = await commentClient.publishCommentToTheme(
          appId,
          theme,
          themeAuthor,
          blockHeight || 0,
          userPubkey.string(),
          commentType,
          commentCidBase32,
          comment,
          refercommentkey,
          signature,
          openFlag,
        );
        if (res === 0) {
          const commentKey = `${blockHeight}/${commentCidBase32}`;
          return [commentKey, null];
        }
      }
      return [null, Errors.ErrPublishCommentToTheme];
    } catch (err) {
      console.warn("publishCommentToTheme error:", err);
      throw err;
    }
  }

  async deleteSelfComment(
    appId: string,
    theme: string,
    themeAuthor: string,
    commentKey: string,
  ): Promise<[number | null, Error | null]> {
    try {
      if (!this.context.AccountBackupDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (this.context.AccountBackupDc.client.token == "") {
        await this.context.AccountBackupDc.client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const parts = commentKey.split("/");
      if (parts.length < 2) {
        return [null, Errors.ErrCommentKeyInvalid];
      }
      const blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      const commentCid = parts[1]!;
      const commentBlockHeight = parts[0]!;
      // commentBlockHeight 转32位无符号整数
      const commentBlockHeightUint32 = parseUint32(commentBlockHeight);
      const hValue: Uint8Array = uint32ToLittleEndianBytes(
        blockHeight ? blockHeight : 0,
      );
      const themeValue: Uint8Array = new TextEncoder().encode(theme);
      const appIdValue: Uint8Array = new TextEncoder().encode(appId);
      const authValue: Uint8Array = new TextEncoder().encode(themeAuthor);
      const cidValue: Uint8Array = new TextEncoder().encode(commentCid);
      const preSign = new Uint8Array([
        ...themeValue,
        ...appIdValue,
        ...authValue,
        ...hValue,
        ...cidValue,
      ]);
      const signature = await this.context.sign(preSign);
      const userPubkey = this.context.getPublicKey();
      const commentClient = new CommentClient(
        this.context.AccountBackupDc.client,
        this.dcNodeClient,
        this.context,
      );
      let delSelfRes: number = -1;
      let delObjRes: number = -1;
      let delSelfError: CommentError | null = null;
      let delObjError: CommentError | null = null;
      try {
        delSelfRes = await commentClient.deleteSelfComment(
          appId,
          theme,
          themeAuthor,
          blockHeight || 0,
          userPubkey.string(),
          commentCid,
          commentBlockHeightUint32,
          signature,
        );
      } catch (error: any) {
        delSelfError = new CommentError(
          "deleteSelfComment error" + (error && error.message),
        );
      }
      try {
        delObjRes = await commentClient.deleteCommentToObj(
          appId,
          theme,
          themeAuthor,
          blockHeight || 0,
          userPubkey.string(),
          commentCid,
          commentBlockHeightUint32,
          signature,
        );
      } catch (error: any) {
        delObjError = new CommentError(
          "deleteCommentToObj error" + (error && error.message),
        );
      }

      if (delSelfRes !== 0) {
        return [
          delSelfRes,
          delSelfError || new CommentError("deleteSelfComment error"),
        ];
      }
      if (delObjRes !== 0) {
        return [
          delObjRes,
          delObjError || new CommentError("deleteCommentToObj error"),
        ];
      }
      return [0, null];
    } catch (err) {
      console.warn("deleteSelfComment error:", err);
      throw err;
    }
  }

  async setObjCommentPublic(
    appId: string,
    theme: string,
    themeAuthor: string,
    commentKey: string,
  ): Promise<[number | null, Error | null]> {
    let client = this.context.AccountBackupDc?.client;
    let temporary = false;
    try {
      const actor = this.context.publicKey?.string();
      if (!actor) return [null, Errors.ErrPublicKeyIsNull];
      const parts = commentKey.split("/");
      const height = Number(parts[0]);
      if (parts.length !== 2 || !/^[0-9]+$/.test(parts[0]!) || !parts[1] ||
          !Number.isSafeInteger(height) || height <= 0 || height > 0xffffffff) {
        return [null, Errors.ErrCommentKeyInvalid];
      }
      const delegated = actor !== themeAuthor;
      if (delegated || !client) {
        const owner = Ed25519PubKey.edPubkeyFromStr(themeAuthor);
        const remote = await this.dc.connectToUserDcPeer(owner.raw);
        if (!remote) return [null, Errors.ErrNoPeerIdIsNull];
        client = remote;
        temporary = true;
      }
      const current = () => {
        if (this.context.publicKey?.string() !== actor) throw new CommentError("Account changed");
      };
      current();
      if (!client.token) await client.GetToken(appId, actor, this.context.sign);
      const blockHeight = await this.chainUtil.getBlockHeight();
      if (!blockHeight) throw new CommentError("Publication height unavailable");
      const enc = new TextEncoder();
      const commentCid = parts[1];
      const h = uint32ToLittleEndianBytes(blockHeight);
      // Keep the v1 owner signature byte-for-byte compatible with older peers.
      // v2 is length-delimited and includes the operator and original row height.
      const preSign = delegated ? new Uint8Array([
        ...enc.encode("dcnet.comment.publish.v2\0"),
        ...[theme, appId, themeAuthor, actor, commentCid].flatMap(value => {
          const bytes = enc.encode(value);
          return [...uint32ToLittleEndianBytes(bytes.length), ...bytes];
        }),
        ...h, ...uint32ToLittleEndianBytes(height),
      ]) : new Uint8Array([
        ...enc.encode(theme), ...enc.encode(appId), ...enc.encode(themeAuthor), ...h, ...enc.encode(commentCid),
      ]);
      current();
      const signature = await this.context.sign(preSign);
      current();
      const commentClient = new CommentClient(client, this.dcNodeClient, this.context);
      const res = await commentClient.setObjCommentPublic(
        appId, theme, themeAuthor, blockHeight, actor, commentCid, height, signature,
      );
      current();
      if (res !== 0) {
        return [res, new CommentError("setObjCommentPublic error")];
      }
      return [0, null];
    } catch (err) {
      console.warn("setObjCommentPublic error:", err);
      throw err;
    } finally {
      await this.closeTemporaryClient(client, temporary);
    }
  }

  async getThemeObj(
    appId: string,
    themeAuthor: string,
    startHeight: number,
    direction: number,
    offset: number,
    limit: number,
    seekKey: string,
  ): Promise<[ThemeObj[] | null, Error | null]> {
    let client = this.context.AccountBackupDc.client;
    let shouldCloseClient = false;
    try {
      if (!this.connectedDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (!client || themeAuthor != this.context.publicKey.string()) {
        //查询他人主题评论
        const authorPublicKey: Ed25519PubKey =
          Ed25519PubKey.edPubkeyFromStr(themeAuthor);
        const connectedClient = await this.dc.connectToUserDcPeer(
          authorPublicKey.raw,
        );
        if (!connectedClient) {
          return [null, Errors.ErrNoPeerIdIsNull];
        }
        client = connectedClient;
        shouldCloseClient = true;
      }
      if (client.token == "") {
        await client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        this.context,
      );

      const res = await commentClient.getThemeObj(
        appId,
        themeAuthor,
        startHeight || 0,
        direction || 0,
        offset || 0,
        limit || 0,
        seekKey || "",
      );
      if (!res) {
        return [[], null];
      }
      const allContent = await this.handleThemeObj(res);
      return [allContent, null];
    } catch (err) {
      console.warn("getThemeObj error:", err);
      throw err;
    } finally {
      await this.closeTemporaryClient(client, shouldCloseClient);
    }
  }

  async getThemeComments(
    appId: string,
    theme: string,
    themeAuthor: string,
    startHeight: number,
    direction: number,
    offset: number,
    limit: number,
    seekKey: string,
    vaccount?: string,
  ): Promise<[ThemeComment[] | null, Error | null]> {
    let client = this.context.AccountBackupDc.client;
    let shouldCloseClient = false;
    try {
      if (!this.connectedDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (!client || themeAuthor != this.context.publicKey.string()) {
        //查询他人主题评论
        const authorPublicKey: Ed25519PubKey =
          Ed25519PubKey.edPubkeyFromStr(themeAuthor);
        const connectedClient = await this.dc.connectToUserDcPeer(
          authorPublicKey.raw,
        );
        if (!connectedClient) {
          return [null, Errors.ErrNoPeerIdIsNull];
        }
        client = connectedClient;
        shouldCloseClient = true;
      }
      if (client.token == "") {
        await client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        this.context,
      );
      const res = await commentClient.getThemeComments(
        appId,
        theme,
        themeAuthor,
        startHeight || 0,
        direction || 0,
        offset || 0,
        limit || 0,
        seekKey || "",
        "",
        vaccount,
      );
      if (!res) {
        return [[], null];
      }
      const allContent = await this.handleThemeComments(res);
      return [allContent || null, null];
    } catch (err) {
      console.warn("getThemeComments error:", err);
      throw err;
    } finally {
      await this.closeTemporaryClient(client, shouldCloseClient);
    }
  }

  async getThemeAuthList(
    appId: string,
    theme: string,
    themeAuthor: string,
    startHeight: number,
    direction: number,
    offset: number,
    limit: number,
    seekKey: string,
    vaccount?: string,
  ): Promise<[ThemeComment[] | null, number, string, Error | null]> {
    let client = this.context.AccountBackupDc.client;
    let shouldCloseClient = false;
    try {
      if (!this.connectedDc?.client) {
        return [null, 0, "", Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, 0, "", Errors.ErrPublicKeyIsNull];
      }
      if (!client || themeAuthor != this.context.publicKey.string()) {
        const authorPublicKey: Ed25519PubKey =
          Ed25519PubKey.edPubkeyFromStr(themeAuthor);
        const connectedClient = await this.dc.connectToUserDcPeer(
          authorPublicKey.raw,
        );
        if (!connectedClient) {
          return [null, 0, "", Errors.ErrNoPeerIdIsNull];
        }
        client = connectedClient;
        shouldCloseClient = true;
      }
      if (client.token == "") {
        await client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        this.context,
      );
      const [authListData, userCount, nextSeekKey] =
        await commentClient.getThemeAuthList(
          appId,
          theme,
          themeAuthor,
          startHeight || 0,
          direction || 0,
          offset || 0,
          limit || 0,
          seekKey || "",
          vaccount,
        );
      if (!authListData) {
        return [[], userCount, nextSeekKey, null];
      }
      const allContent = await this.handleThemeComments(authListData);
      return [allContent || null, userCount, nextSeekKey, null];
    } catch (err) {
      console.warn("getThemeAuthList error:", err);
      throw err;
    } finally {
      await this.closeTemporaryClient(client, shouldCloseClient);
    }
  }

  async configAuth(
    appId: string,
    themeAuthor: string,
    theme: string,
    authPubkey: string,
    permission: number,
    remark: string,
    vaccount?: string,
  ): Promise<[number | null, Error | null]> {
    if (!theme.endsWith("_authlist")) {
      theme = theme + "_authlist";
    }
    if (!this.context.publicKey) {
      return [null, Errors.ErrPublicKeyIsNull];
    }

    const userPubkey = this.context.publicKey;
    let userPubkeyStr = userPubkey.string();

    let client = this.context.AccountBackupDc.client;
    let shouldCloseClient = false;
    try {
      if (themeAuthor != userPubkeyStr) {
        //查询他人主题评论
        const authorPublicKey: Ed25519PubKey =
          Ed25519PubKey.edPubkeyFromStr(themeAuthor);
        const connectedClient = await this.dc.connectToUserDcPeer(
          authorPublicKey.raw,
        );
        if (!connectedClient) {
          return [null, Errors.ErrNoPeerIdIsNull];
        }
        client = connectedClient;
        shouldCloseClient = true;
      }
      if (!client) {
        return [null, new Error("ErrConnectToAccountPeersFail")];
      }

      if (client.peerAddr === null) {
        return [null, new Error("ErrConnectToAccountPeersFail")];
      }
      if (client.token == "") {
        await client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const themeAuthorPubkey: Ed25519PubKey =
        Ed25519PubKey.edPubkeyFromStr(themeAuthor);

      let forPubkeyHex: string;
      try {
        const forPubkey = Ed25519PubKey.edPubkeyFromStr(authPubkey);
        forPubkeyHex = forPubkey.string();
      } catch (error) {
        forPubkeyHex = authPubkey;
      }

      const content = `${forPubkeyHex}:${permission}:${remark}`;

      // Generate contentCid (sha256 of content)
      const commentUint8 = new TextEncoder().encode(content);
      const contentHash = await sha256(commentUint8);
      const contentCid = base32.encode(contentHash);

      // Get blockchain height
      let blockHeight: number;
      try {
        blockHeight = (await this.chainUtil.getBlockHeight()) || 0;
      } catch (error) {
        return [null, new Error("ErrGetBlockHeightFail")];
      }

      const contentSize = commentUint8.length;

      // Create binary representation of blockHeight (little endian)
      const hValue: Uint8Array = uint32ToLittleEndianBytes(
        blockHeight ? blockHeight : 0,
      );
      // Create binary representation of type (little endian)
      const typeValue: Uint8Array = uint32ToLittleEndianBytes(
        CommentType.Comment,
      );
      // sign(Theme+appId+objAuthor+blockheight+contentCid)
      const themeValue: Uint8Array = new TextEncoder().encode(theme);
      const appIdValue: Uint8Array = new TextEncoder().encode(appId);
      const themeAuthorValue: Uint8Array = new TextEncoder().encode(
        themeAuthorPubkey.string(),
      );
      const contentCidValue: Uint8Array = new TextEncoder().encode(contentCid);
      let preSign = new Uint8Array([
        ...themeValue,
        ...appIdValue,
        ...themeAuthorValue,
        ...hValue,
        ...contentCidValue,
        ...typeValue,
      ]);

      const signature = await this.context.sign(preSign);

      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        this.context,
      );
      try {
        const res = await commentClient.configThemeObjAuth(
          theme,
          appId,
          themeAuthor,
          blockHeight,
          userPubkeyStr,
          contentCid,
          content,
          contentSize,
          CommentType.Comment,
          signature,
          vaccount,
        );

        if (res !== 0) {
          return [res, new Error(`configThemeObjAuth fail, resFlag: ${res}`)];
        } else {
          return [0, null];
        }
      } catch (error: any) {
        return [null, error];
      }
    } finally {
      await this.closeTemporaryClient(client, shouldCloseClient);
    }
  }

  async getAuthList(
    appId: string,
    themeAuthor: string,
    theme: string,
    vaccount?: string,
  ): Promise<[ThemeAuthInfo[] | null, ThemeComment[] | null, Error | null]> {
    if (!theme.endsWith("_authlist")) {
      theme = theme + "_authlist";
    }
    let seekKey: string = "";
    let originAuthList: ThemeComment[] = [];
    let authList: ThemeAuthInfo[] = [];
    try {
      while (true) {
        const commentManager = new CommentManager(this.context);
        const res = await commentManager.getThemeComments(
          appId,
          theme,
          themeAuthor,
          0,
          Direction.Forward,
          0,
          1000,
          seekKey || "",
          vaccount,
        );
        if (res[0] && res[0].length == 0) {
          return [authList, originAuthList, null];
        }

        const resList = res[0];
        if (!resList || resList.length == 0) {
          break;
        }
        for (let i = 0; i < resList.length; i++) {
          originAuthList.push(resList[i]!);
          const content = resList[i]!.comment;
          const parts = content.split(":");
          if (parts.length < 2) {
            continue;
          }
          const authPubkey = parts[0]!;
          const permission = parseInt(parts[1]!);
          const remark = content.substring(
            authPubkey.length + parts[1]!.length + 2,
          );
          authList.push({
            pubkey: authPubkey,
            permission: permission,
            remark: remark,
          });
        }
        if (resList.length < 1000) {
          break;
        }
        seekKey = `${resList[resList.length - 1]!.blockheight}/${
          resList[resList.length - 1]!.commentCid
        }`;
      }
    } catch (error: any) {
      return [authList, originAuthList, error];
    }
    return [authList, originAuthList, null];
  }

  async getUserComments(
    appId: string,
    userPubkey: string,
    startHeight: number,
    direction: number,
    offset: number,
    limit: number,
    seekKey: string,
  ): Promise<[ThemeComment[] | null, Error | null]> {
    let client = this.context.AccountBackupDc.client;
    let shouldCloseClient = false;
    try {
      if (!this.connectedDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (this.connectedDc.client.token == "") {
        await this.connectedDc.client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      if (userPubkey != this.context.publicKey.string()) {
        //查询他人主题评论
        const userPublicKey: Ed25519PubKey =
          Ed25519PubKey.edPubkeyFromStr(userPubkey);
        const connectedClient = await this.dc.connectToUserDcPeer(
          userPublicKey.raw,
        );
        if (!connectedClient) {
          return [null, Errors.ErrNoPeerIdIsNull];
        }
        client = connectedClient;
        shouldCloseClient = true;
      }
      if (!client) {
        return [null, new Error("ErrConnectToAccountPeersFail")];
      }
      if (client.token == "") {
        await client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }

      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        this.context,
      );
      const res = await commentClient.getUserComments(
        appId,
        userPubkey,
        startHeight || 0,
        direction || 0,
        offset || 0,
        limit || 0,
        seekKey || "",
        "",
      );
      if (!res) {
        return [[], null];
      }
      const allContent = await this.handleThemeComments(res);
      return [allContent || null, null];
    } catch (err) {
      console.warn("getUserComments error:", err);
      throw err;
    } finally {
      await this.closeTemporaryClient(client, shouldCloseClient);
    }
  }

  private closeTemporaryClient = async (
    client: { peerAddr?: Multiaddr | null } | null | undefined,
    shouldCloseClient: boolean,
  ): Promise<void> => {
    if (!shouldCloseClient || !client?.peerAddr || !this.dcNodeClient?.libp2p) {
      return;
    }

    const isSamePeer = (
      left?: Multiaddr | null,
      right?: Multiaddr | null,
    ): boolean => {
      if (!left || !right) {
        return false;
      }
      const leftPeerId = getPeerIdString(left);
      const rightPeerId = getPeerIdString(right);
      if (leftPeerId && rightPeerId) {
        return leftPeerId === rightPeerId;
      }
      return left.toString() === right.toString();
    };

    const tempPeerAddr = client.peerAddr;
    const connectedPeerAddr = this.connectedDc?.client?.peerAddr;
    const backupPeerAddr = this.context.AccountBackupDc?.client?.peerAddr;

    // If the temporary client resolves to a shared base peer, do not close it.
    if (
      isSamePeer(tempPeerAddr, connectedPeerAddr) ||
      isSamePeer(tempPeerAddr, backupPeerAddr)
    ) {
      return;
    }

    try {
      await this.dcNodeClient.libp2p.hangUp(client.peerAddr);
    } catch (error) {
      console.warn("closeTemporaryClient hangUp error:", error);
    }
  };

  private handleThemeObj = async (
    fileContentString: string,
  ): Promise<ThemeObj[]> => {
    const reader = new BrowserLineReader(fileContentString);

    let allContent: Array<ThemeObj> = [];
    // readLine 循环
    while (true) {
      const { line, error } = readLine(reader);
      if (error && error.message !== "EOF") {
        console.warn("读取错误:", error);
        break;
      } else if (line) {
        // 将Uint8Array转回字符串
        const decoder = new TextDecoder();
        const lineString = decoder.decode(line);
        if (!lineString) {
          break;
        }
        const content = this.parseThemeObjLine(lineString);
        if (content) {
          allContent.push(content);
        }
      }
    }
    return allContent;
  };
  private handleThemeComments = async (
    fileContentString: string,
  ): Promise<ThemeComment[]> => {
    const reader = new BrowserLineReader(fileContentString);
    let allContent: Array<ThemeComment> = [];

    if (!this.context.getPublicKey()) {
      return [];
    }
    // readLine 循环
    while (true) {
      const { line, error } = readLine(reader);
      if (error && error.message !== "EOF") {
        console.warn("读取错误:", error);
        break;
      } else if (line) {
        // 将Uint8Array转回字符串
        const decoder = new TextDecoder();
        const lineString = decoder.decode(line);
        if (!lineString) {
          break;
        }
        const content = this.parseThemeCommentLine(lineString);
        if (content) {
          allContent.push(content);
        }
      }
    }
    return allContent;
  };

  private parseThemeObjLine(lineString: string): ThemeObj | null {
    let decodedLine: Uint8Array;
    try {
      decodedLine = base32.decode(lineString);
    } catch {
      console.warn("skip invalid base32 theme obj line");
      return null;
    }

    try {
      return this.mapThemeObj(dcnet.pb.AddThemeObjRequest.decode(decodedLine));
    } catch {
      try {
        const parsed = JSON.parse(
          new TextDecoder().decode(decodedLine),
        ) as ThemeObj;
        return parsed;
      } catch {
        console.warn("skip invalid theme obj line");
        return null;
      }
    }
  }

  private parseThemeCommentLine(lineString: string): ThemeComment | null {
    let decodedLine: Uint8Array;
    try {
      decodedLine = base32.decode(lineString);
    } catch {
      console.warn("skip invalid base32 theme comment line");
      return null;
    }

    try {
      return this.mapThemeComment(
        dcnet.pb.PublishCommentToThemeRequest.decode(decodedLine),
      );
    } catch {
      try {
        const decodedText = new TextDecoder().decode(decodedLine);
        return JSON.parse(decodedText) as ThemeComment;
      } catch {
        console.warn("skip invalid theme comment line");
        return null;
      }
    }
  }

  private mapThemeObj(content: dcnet.pb.AddThemeObjRequest): ThemeObj {
    return {
      theme: uint8ArrayToString(content.theme),
      appId: uint8ArrayToString(content.appId),
      blockheight: content.blockheight,
      commentSpace: content.commentSpace,
      allowSpace: content.allowSpace,
      userPubkey: uint8ArrayToString(content.userPubkey),
      openFlag: content.openFlag,
      signature: uint8ArrayToHex(content.signature),
      CCount: content.CCount,
      UpCount: content.UpCount,
      DownCount: content.DownCount,
      TCount: content.TCount,
      vaccount: uint8ArrayToString(content.vaccount),
    };
  }

  private mapThemeComment(
    content: dcnet.pb.PublishCommentToThemeRequest,
  ): ThemeComment {
    return {
      theme: uint8ArrayToString(content.theme),
      appId: uint8ArrayToString(content.appId),
      themeAuthor: uint8ArrayToString(content.themeAuthor),
      blockheight: content.blockheight,
      userPubkey: uint8ArrayToString(content.userPubkey),
      commentCid: uint8ArrayToString(content.commentCid),
      comment: uint8ArrayToString(content.comment),
      commentSize: content.commentSize,
      status: content.status,
      refercommentkey: uint8ArrayToString(content.refercommentkey),
      CCount: content.CCount,
      UpCount: content.UpCount,
      DownCount: content.DownCount,
      TCount: content.TCount,
      type: content.type,
      signature: uint8ArrayToHex(content.signature),
      vaccount: uint8ArrayToString(content.vaccount),
    };
  }

  async getAuthListUserCount(
    appId: string,
    themeAuthor: string,
    theme: string,
    vaccount?: string,
  ): Promise<[number | null, Error | null]> {
    let client = this.context.AccountBackupDc.client;
    let shouldCloseClient = false;
    try {
      if (!this.connectedDc?.client) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      if (!this.context.publicKey) {
        return [null, Errors.ErrPublicKeyIsNull];
      }
      if (!client || themeAuthor != this.context.publicKey.string()) {
        const authorPublicKey: Ed25519PubKey =
          Ed25519PubKey.edPubkeyFromStr(themeAuthor);
        const connectedClient = await this.dc.connectToUserDcPeer(
          authorPublicKey.raw,
        );
        if (!connectedClient) {
          return [null, Errors.ErrNoPeerIdIsNull];
        }
        client = connectedClient;
        shouldCloseClient = true;
      }
      if (client.token == "") {
        await client.GetToken(
          appId,
          this.context.publicKey.string(),
          this.context.sign,
        );
      }
      const commentClient = new CommentClient(
        client,
        this.dcNodeClient,
        this.context,
      );
      const [count, err] = await commentClient.getAuthListUserCount(
        appId,
        themeAuthor,
        theme,
        vaccount,
      );
      if (err) {
        return [null, err];
      }
      return [count, null];
    } catch (err) {
      console.warn("getAuthListUserCount error:", err);
      throw err;
    } finally {
      await this.closeTemporaryClient(client, shouldCloseClient);
    }
  }
}
