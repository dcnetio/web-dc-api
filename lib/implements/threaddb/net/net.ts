import {
  peerIdFromPublicKey,
  peerIdFromPrivateKey,
  peerIdFromMultihash,
  peerIdFromString,
} from "@libp2p/peer-id";
import { jwtDecode } from "jwt-decode";
import { keys } from "@libp2p/crypto";
import { Multiaddr as TMultiaddr, multiaddr } from "@multiformats/multiaddr"; // 多地址库
import { Head } from "../core/head";
import { ThreadID } from "@textile/threads-id";
import { Ed25519PrivKey, Ed25519PubKey } from "../../../common/dc-key/ed25519";
import type {
  PeerId,
  PublicKey,
  PrivateKey,
  Ed25519PublicKey,
} from "@libp2p/interface";
import { SymmetricKey, Key as ThreadKey } from "../common/key";
import { validateIDData } from "../lsstoreds/global";
import {
  ThreadInfo,
  IThreadLogInfo,
  SymKey,
  IThreadInfo,
  ThreadMuliaddr,
  type PullThreadOptions,
} from "../core/core";
import { ThreadToken } from "../core/identity";
import { ILogstore } from "../core/logstore";
import { Datastore, Key } from "interface-datastore";
import { Blocks } from "helia";
import { DAGCBOR } from "@helia/dag-cbor"; // DAGService
import * as dagCBOR from "@ipld/dag-cbor";
import { IRecord, IThreadRecord } from "../core/record";
import { DCGrpcServer } from "./grpcserver";
import { Libp2p } from "@libp2p/interface";
import { dc_protocol } from "../../../common/define";
import { EventFromNode, Event } from "../cbor/event";
import { Node } from "../cbor/node";
import { IPLDNode } from "../core/core";
import {
  ThreadRecord,
  PeerRecords,
  netPullingLimit,
} from "./define";

const IOS_RECORD_PULL_LIMIT = 100;

import { CID } from "multiformats/cid";
import { getHeadUndef } from "../core/head";
import {
  GetRecord,
  CreateRecord,
  logToProto,
  logFromProto,
  CreateRecordConfig,
} from "../cbor/record";
import { IThreadEvent } from "../core/event";
import { DBClient } from "../dbclient";
import { Client } from "../../../common/dcapi";
import { App, Connector, Net, PubKey, Token } from "../core/app";
import { ChainUtil } from "../../../common/chain";
import { BrowserType, DcUtil } from "../../../common/dcutil";
import { CreateEvent } from "../cbor/event";
import { Errors } from "../core/db";
import { net as net_pb } from "../pb/net_pb";
import { PermanentAddrTTL } from "../common/logstore";
import { PeerStatus } from "../../../common/types/types";
import {
  PeerIDConverter,
  MultiaddrConverter,
  CidConverter,
  ThreadIDConverter,
  KeyConverter,
  ProtoKeyConverter,
  json,
} from "../pb/proto-custom-types";
import { AsyncMutex } from "../common/AsyncMutex";
import { DCContext } from "../../../interfaces";
import { time } from "console";
import { hexToUtf8, getPeerIdString } from "../../../util/utils";

/**
 * Creates a new ThreadRecord
 */
function newRecord(r: IRecord, id: ThreadID, lid: PeerId): IThreadRecord {
  return new ThreadRecord(r, id, lid);
}

type PendingPush = {
  tid: ThreadID;
  lid: PeerId;
  rec?: IRecord;
  cid: CID;
  key: string;
  logKey: string;
  counter: number;
  attempts: number;
  nextAttemptAt: number;
};

// 定义 Network 类
export class Network implements Net {
  bstore: Blocks;
  private logstore: ILogstore;
  private dcChain: ChainUtil;
  private dc: DcUtil;
  private dagService: DAGCBOR;
  private hostID: string;
  private context: DCContext;
  private server: DCGrpcServer;
  private libp2p: Libp2p;
  private connectors: Record<string, Connector>;
  private cachePeers: Record<string, TMultiaddr> = {};
  private tokenCache: Map<string, { token: string; expiresAt: number }> =
    new Map();
  private threadMutexes: Record<string, AsyncMutex> = {};
  private recordSyncMutexes: Record<string, AsyncMutex> = {};
  private recentFullRecordPulls: Map<string, number> = new Map();
  private knownLogs: Set<string> = new Set();
  private pushKeys = new Set<string>();
  private pushQueue = new Map<string, PendingPush[]>();
  private pushWorkerStarted = false;

  constructor(
    dcUtil: DcUtil,
    dcChain: ChainUtil,
    libp2p: Libp2p,
    grpcServer: DCGrpcServer,
    logstore: ILogstore,
    bstore: Blocks,
    dagService: DAGCBOR,
    context: DCContext,
  ) {
    this.logstore = logstore;
    this.hostID = libp2p.peerId.toString();
    this.context = context;
    this.bstore = bstore;
    this.dagService = dagService;
    this.libp2p = libp2p;
    this.server = grpcServer;
    this.server.setNetwork(this);
    this.connectors = {};
    this.dcChain = dcChain;
    this.dc = dcUtil;
  }

  // 签名,后续应该改成发送到钱包iframe中签名,发送数据包含payload和用户公钥
  sign = async (payload: Uint8Array): Promise<Uint8Array> => {
    if (!this.context) {
      throw new Error("privKey is null");
    }
    const signature = this.context.sign(payload);
    return signature;
  };

  getDagService(): DAGCBOR {
    return this.dagService;
  }

  async getClient(peerId: PeerId): Promise<[Client | null, Error | null]> {
    try {
      let cachedFlag = true;
      const cacheAddr = this.cachePeers[peerId.toString()];
      let peerAddr: TMultiaddr | null = cacheAddr || null;
      let peerStatus: PeerStatus | null = PeerStatus.PeerStatusOnline;
      if (!cacheAddr) {
        cachedFlag = false;
        [peerAddr, peerStatus] = await this.dcChain.getDcNodeWebrtcDirectAddr(
          peerId.toString(),
        );
      }

      if (!peerAddr) {
        throw new Error("peerAddr is null");
      }
      if (peerStatus !== PeerStatus.PeerStatusOnline) {
        throw new Error("peerStatus is not online");
      }
      if (!this.context.publicKey) {
        throw new Error("publicKey is null");
      }

      const addr = multiaddr(peerAddr);
      const client = new Client(this.libp2p, this.bstore, addr, dc_protocol);
      //获取token
      const appId = this.context.appInfo.appId || "";
      const pubKeyStr = this.context.publicKey.string();
      const cacheKey = peerId.toString() + appId + pubKeyStr;

      let token = "";
      const cachedToken = this.tokenCache.get(cacheKey);

      if (cachedToken && cachedToken.expiresAt > Date.now() / 1000) {
        token = cachedToken.token;
        client.setToken(token, appId, pubKeyStr);
      } else {
        token = await client.GetToken(
          appId,
          pubKeyStr,
          (payload: Uint8Array): Promise<Uint8Array> => {
            return this.sign(payload);
          },
        );
        if (token) {
          try {
            const decoded: any = jwtDecode(token);
            // 服务端有效时间1小时，这里设置50分钟过期，预留10分钟
            const iat = decoded.iat || Date.now() / 1000;
            const expiresAt = iat + 50 * 60;
            this.tokenCache.set(cacheKey, {
              token,
              expiresAt: expiresAt,
            });
          } catch (e) {
            console.warn("decode token error", e);
          }
        }
      }
      if (!token) {
        if (cachedFlag) {
          let _: PeerStatus | null = null;
          [peerAddr, _] = await this.dcChain.getDcNodeWebrtcDirectAddr(
            peerId.toString(),
          );
          delete this.cachePeers[peerId.toString()];
          if (!peerAddr) {
            throw new Error("peerAddr is null");
          }
          const addr = multiaddr(peerAddr);
          const client = new Client(
            this.libp2p,
            this.bstore,
            addr,
            dc_protocol,
          );
          const token = await client.GetToken(
            appId,
            pubKeyStr,
            (payload: Uint8Array) => {
              return this.sign(payload);
            },
          );
          if (token) {
            try {
              const decoded: any = jwtDecode(token);
              // 服务端有效时间1小时，这里设置50分钟过期，预留10分钟
              const iat = decoded.iat || Date.now() / 1000;
              const expiresAt = iat + 50 * 60;
              this.tokenCache.set(cacheKey, {
                token,
                expiresAt: expiresAt,
              });
            } catch (e) {
              console.warn("decode token error", e);
            }
          }
          if (token) {
            this.cachePeers[peerId.toString()] = peerAddr;
            return [client, null];
          }
        }
        throw new Error("get token is null");
      }
      this.cachePeers[peerId.toString()] = peerAddr;
      return [client, null];
    } catch (err) {
      return [null, err as Error];
    }
  }

  getMutexForThread(threadId: string): AsyncMutex {
    if (!this.threadMutexes[threadId]) {
      this.threadMutexes[threadId] = new AsyncMutex();
    }
    return this.threadMutexes[threadId];
  }

  private getRecordSyncMutex(threadId: string): AsyncMutex {
    if (!this.recordSyncMutexes[threadId]) {
      this.recordSyncMutexes[threadId] = new AsyncMutex();
    }
    return this.recordSyncMutexes[threadId];
  }

  private async withThreadWriteLock<T>(tid: ThreadID, fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      const mutex = this.getMutexForThread(tid.toString());
      await mutex.acquire();
      try {
        return await fn();
      } finally {
        mutex.release();
      }
    };
    if (typeof navigator !== "undefined" && navigator.locks?.request) {
      return navigator.locks.request(`web-dc-api:thread-write:${tid.toString()}`, run);
    }
    return run();
  }

  async getPeers(id: ThreadID): Promise<PeerId[] | undefined> {
    const [connector] = this.getConnector(id);
    let peers: string[] | undefined;
    let lookupError: unknown;
    try {
      peers = await this.dcChain.getObjNodes(id.toString());
    } catch (err) {
      lookupError = err;
    }
    // Pull, push and refresh must agree on the storage peer for a new thread.
    const creator = connector?.creator;
    if (connector && creator) {
      if (peers?.length || connector.closed || creator.expiresAt <= Date.now() ||
          creator.owner !== this.context.publicKey || this.getConnector(id)[0] !== connector ||
          creator.peer.toString() === this.hostID) {
        connector.creator = undefined;
      } else {
        return [creator.peer];
      }
    }
    if (lookupError) throw lookupError;
    if (!peers?.length) return undefined;
    const peerIds: PeerId[] = [];
    for (const peer of peers) {
      const peerStr = hexToUtf8(peer.slice(2));
      const peerId = peerIdFromString(peerStr);
      if (!peerId) {
        continue;
      }
      peerIds.push(peerId);
    }
    return peerIds;
  }

  /**
   * 创建threaddb
   */
  async createThread(
    id: ThreadID,
    options: {
      token: ThreadToken;
      logKey?: Ed25519PrivKey | Ed25519PubKey;
      threadKey?: ThreadKey;
    },
  ): Promise<ThreadInfo> {
    if (!this.context.publicKey) {
      throw new Error("Identity creation failed.");
    }
    const identity = this.context.publicKey;

    await this.ensureUniqueLog(id, options.logKey, identity);
    const threadKey = options.threadKey || this.generateRandomKey();

    const threadInfo = new ThreadInfo(id, [], [], threadKey);

    await this.logstore.addThread(threadInfo);
    const logInfo = await this.createLog(id, options.logKey, identity);
    threadInfo.logs.push(logInfo);
    return threadInfo;
  }

  /**
   * 从多地址添加threaddb
   *
   * @param addr 包含threaddb ID的多地址
   * @param options threaddb 选项
   * @returns 带有地址的threaddb 信息
   */
  async addThread(
    addr: ThreadMuliaddr,
    options: {
      token?: ThreadToken | undefined;
      logKey?: Ed25519PrivKey | Ed25519PubKey | undefined;
      threadKey?: ThreadKey | undefined;
    } = {},
  ): Promise<ThreadInfo> {
    try {
      // 从多地址提取threaddb ID
      const idStr = addr.id.toString();
      if (!idStr) {
        throw new Error("Invalid thread address");
      }
      const id = ThreadID.fromString(idStr);
      // 验证身份
      let identity = await this.validate(id, options.token);
      if (identity) {
        console.debug(`Adding thread with identity: ${identity.toString()}`);
      } else {
        identity = this.context.publicKey;
      }
      const peerAddr = addr.addr;
      // 获取对等点信息
      const peerId = getPeerIdString(peerAddr);
      if (!peerId) {
        throw new Error("Invalid peer address");
      }

      const pid = peerIdFromString(peerId);
      const addFromSelf = pid.toString() === this.hostID;

      // 确保日志唯一性
      await this.ensureUniqueLog(id, options.logKey, identity);

      // try {
      //   await this.logstore.getThread(id);
      // } catch (err: any) {
      //   if (err.message === "Thread not found") {
      //     throw new Error(`Cannot retrieve thread from self: ${err.message}`);
      //   }
      //   throw err;
      // }

      // 添加threaddb 到存储
      const threadInfo = new ThreadInfo(id, [], [], options.threadKey);
      await this.logstore.addThread(threadInfo);

      // 如果可以读取或有日志密钥，则创建日志
      if (
        (options.threadKey && options.threadKey.canRead()) ||
        options.logKey
      ) {
        const logInfo = await this.createLog(id, options.logKey, identity);
        threadInfo.logs.push(logInfo);
      }
      if (addFromSelf) {
        await this.updateLogsFromPeer(id, pid);
      }

      // 返回带有地址的threaddb 信息
      return this.getThreadWithAddrs(id);
    } catch (err) {
      throw new Error(
        `Failed to add thread: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 获取threaddb 信息
   * 返回包含地址的threaddb 信息对象
   *
   * @param id threaddb ID
   * @param options 选项，可以包含令牌等
   * @returns 包含地址的threaddb 信息
   * @throws 如果threaddb 验证失败或threaddb 不存在
   */
  async getThread(
    id: ThreadID,
    options: { token?: ThreadToken } = {},
  ): Promise<ThreadInfo> {
    try {
      // 验证threaddb ID和令牌
      await this.validate(id, options.token);

      // 获取带有地址的threaddb 信息
      return this.getThreadWithAddrs(id);
    } catch (err) {
      throw new Error(
        `Error getting thread ${id.toString()}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 从连接的远程对等点获取线程信息
   *
   * @param id 线程ID
   * @param options 线程选项
   * @returns 线程信息对象
   * @throws 如果连接刷新失败或获取线程信息失败
   */
  async getThreadFromPeer(
    id: ThreadID,
    peerId: PeerId,
    options: { token?: ThreadToken } = {},
  ): Promise<ThreadInfo> {
    try {
      const [client, _] = await this.getClient(peerId);
      if (!client) {
        throw new Error("Failed to get client");
      }
      const dbClient = new DBClient(client, this.dc, this, this.logstore);
      return await dbClient.getThreadFromPeer(id, peerId, options);
    } catch (err) {
      throw new Error(
        `Error getting thread from peer: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 删除线程
   *
   * @param id 线程ID
   * @param options 线程选项
   * @returns 无返回值
   * @throws 如果验证失败或线程正在被使用
   */
  async deleteThread(
    id: ThreadID,
    options: { token?: ThreadToken; apiToken?: Token } = {},
  ): Promise<void> {
    try {
      // 验证线程ID和令牌
      await this.validate(id, options.token);

      // 检查线程是否被应用使用
      const [_, ok] = this.getConnectorProtected(id, options.apiToken);
      if (!ok) {
        throw new Error("Cannot delete thread: thread in use");
      }
      console.debug(`Deleting thread ${id.toString()}...`);
      const mutex = this.getMutexForThread(id.toString());
      await mutex.acquire();
      try {
        // 执行删除操作
        await this.logstore.deleteThread(id);
        delete this.connectors[id.toString()];
      } finally {
        mutex.release();
      }
    } catch (err) {
      throw new Error(
        `Failed to delete thread: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 验证threaddb  ID 和 Token
   */
  async validate(
    id: ThreadID,
    token?: ThreadToken,
  ): Promise<Ed25519PubKey | undefined> {
    if (!validateIDData(id.toBytes())) {
      throw new Error("Invalid thread ID.");
    }
    if (!token) {
      return;
    }
    return token.pubKey();
  }

  /**
   * 确保日志唯一性
   * 检查给定threaddb 是否已存在具有相同密钥或身份的日志
   */
  async ensureUniqueLog(
    id: ThreadID,
    key?: Ed25519PrivKey | Ed25519PubKey,
    identity?: PublicKey,
  ): Promise<void> {
    try {
      const thrd = await this.logstore.getThread(id);

      // threaddb 存在，继续检查
      let lid: PeerId;

      if (key) {
        // 根据密钥类型处理
        if (key instanceof Ed25519PubKey) {
          lid = peerIdFromPublicKey(key);
        } else if (key instanceof Ed25519PrivKey) {
          lid = peerIdFromPrivateKey(key);
        } else {
          throw new Error("Invalid log key");
        }
      } else {
        // 没有提供密钥，检查是否有此身份的日志
        if (!identity) {
          throw new Error("Either key or identity must be provided");
        }

        try {
          const lidb = await this.logstore.metadata.getBytes(
            id,
            identity.toString(),
          );
          if (!lidb || lidb.length === 0) {
            // 检查是否有旧式"own"（未索引）日志
            if (identity.equals(this.context.publicKey)) {
              const firstPrivKeyLog = thrd.getFirstPrivKeyLog();
              if (firstPrivKeyLog && firstPrivKeyLog.privKey) {
                throw new Error("Thread exists");
              }
            }
            return;
          }
          const lidbstr = new TextDecoder().decode(lidb);
          // 从字节转换为PeerId
          lid = peerIdFromString(lidbstr);
        } catch (error) {
          throw error;
        }
      }

      try {
        const lginfo = await this.logstore.getLog(id, lid);
        if (lginfo) {
          // 如果到达这里，说明日志存在
          throw new Error("Log exists");
        }
      } catch (error: any) {
        if (error.message === Errors.ErrLogNotFound.message) {
          return;
        }
        throw error;
      }
    } catch (error: any) {
      if (error.message === Errors.ErrThreadNotFound.message) {
        return;
      }
      throw error;
    }
  }

  /**
   * Get thread information with addresses
   */
  async getThreadWithAddrs(id: ThreadID): Promise<ThreadInfo> {
    try {
      const tinfo = await this.logstore.getThread(id);
      // Get host addresses
      const hostAddrs = this.libp2p.getMultiaddrs();
      const resultAddrs: ThreadMuliaddr[] = [];

      // Encapsulate each address with peer and thread components
      for (const addr of hostAddrs) {
        const withPeerId = addr.encapsulate(
          `/p2p/${this.libp2p.peerId.toString()}`,
        );
        const threadMultiaddr = new ThreadMuliaddr(withPeerId as any, tinfo.id);
        resultAddrs.push(threadMultiaddr);
      }
      tinfo.addrs = resultAddrs;
      return tinfo;
    } catch (err) {
      throw err;
    }
  }

  /**
   * Process pulled records
   */
  private async _processPulledRecords(
    id: ThreadID,
    recs: Record<string, PeerRecords>,
  ): Promise<void> {
    // Check the response before advancing any log. Preflight warms the record
    // cache. Only loadRecords persists the blocks after signature verification.
    for (const batch of Object.values(recs)) {
      for (const record of batch.records) {
        const block = await record.getBlock(this.bstore);
        const event = block instanceof Event ? block : await EventFromNode(block as Node);
        await event.getHeader(this.bstore);
        await event.getBody(this.bstore);
      }
    }
    for (const [logId, batch] of Object.entries(recs)) {
      if (batch.records.length === 0) continue;
      await this.putRecords(id, peerIdFromString(logId), batch.records, batch.counter);
    }
  }

  /**
   * Pull thread updates from peers
   */
  async pullThread(
    id: ThreadID,
    timeout: number,
    options: PullThreadOptions,
  ): Promise<void> {
    try {
      await this.pullThreadDeal(id, options.multiPeersFlag);
    } catch (err) {
      throw Object.assign(new Error(
        `Error pulling thread ${id.toString()}: ${err instanceof Error ? err.message : String(err)}`,
      ), { cause: err });
    }
  }

  async addMany(nodes: IPLDNode[]): Promise<void> {
    for (const node of nodes) {
      await this.bstore.put(node.cid(), node.data());
    }
  }
  private readonly historyRepairs = new Map<string, Promise<boolean>>();

  pendingHistoryRepair(thread: string): Promise<boolean> | undefined {
    return this.historyRepairs.get(thread);
  }

  async historyComplete(id: ThreadID): Promise<boolean> {
    return !!await this.logstore.metadata.getBool(id, "record-application-repair-v1");
  }

  async markSnapshotComplete(id: ThreadID): Promise<void> {
    await this.logstore.metadata.putBool(id, "record-application-repair-v1", true);
  }

  /** Explicit maintenance only. Never run from login, refresh or peer notifications. */
  repairHistory(tid: ThreadID): Promise<boolean> {
    const key = tid.toString();
    const pending = this.historyRepairs.get(key);
    if (pending) return pending;
    const task = this.repairThreadRecords(tid)
      .finally(() => this.historyRepairs.delete(key));
    this.historyRepairs.set(key, task);
    return task;
  }

  private async repairThreadRecords(tid: ThreadID): Promise<boolean> {
    const [connector, connected] = this.getConnector(tid);
    if (!connected || !connector || connector.closed) throw new Error("Database is not open");
    const checkSession = () => {
      if (connector.closed || this.getConnector(tid)[0] !== connector) {
        throw new Error("Database connection changed during history repair");
      }
    };
    const metadata = this.logstore.metadata;
    const repairKey = "record-application-repair-v1";
    if (await metadata.getBool(tid, repairKey)) return false;

    // Only race reads. An abandoned read can never dispatch events or advance a cursor.
    const controller = new AbortController();
    const read = async <T>(operation: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([operation, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("History read timed out")), 15000);
        })]);
      } catch (error) {
        controller.abort();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    const { logs } = await this.logstore.getThread(tid);
    let changed = false;
    for (const log of logs) {
      let cid = log.head?.id;
      if (!cid) continue;
      const key = "record-repair-next-v1/" + log.id.toString();
      const saved = await metadata.getString(tid, key);
      if (saved === "done") continue;
      if (saved) cid = CID.parse(saved);
      const visited = new Set<string>();
      while (cid) {
        // Full-document events and persisted per-document revisions (including deletes)
        // allow newest-first pages. Never split the events inside a record.
        const page: { record: IThreadRecord; createtime: BigInt }[] = [];
        while (cid && page.length < 32) {
          const batch: IThreadRecord[] = [];
          while (cid && batch.length < 4) {
            checkSession();
            const recordId = cid.toString();
            if (visited.has(recordId)) throw new Error("Cycle in database record history");
            visited.add(recordId);
            const record: IRecord = await read(this.getRecord(tid, cid, controller.signal));
            if (record.cid().toString() !== recordId) throw new Error("History CID mismatch");
            batch.push(newRecord(record, tid, log.id));
            cid = record.prevID();
          }
          checkSession();
          page.push(...await read(Promise.all(batch.map(async record => ({
            record, createtime: await connector.getNetRecordCreateTime(record, controller.signal),
          })))));
        }
        checkSession();
        page.sort((a, b) => a.createtime < b.createtime ? -1 : a.createtime > b.createtime ? 1 : 0);
        const error = await connector.handleNetRecords(page.map(entry => entry.record));
        if (error) throw error;
        changed = true;
        checkSession();
        await metadata.putString(tid, key, cid?.toString() || "done");
        if (cid) await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    checkSession();
    await metadata.putBool(tid, repairKey, true);
    return changed;
  }

  async pullThreadDeal(
    tid: ThreadID,
    multiPeersFlag: boolean = false,
  ): Promise<Record<string, PeerRecords>> {
    const mutex = this.getRecordSyncMutex(tid.toString());
    await mutex.acquire();
    const initial = { empty: false };
    try {
      let [offsets, peers] = await this.threadOffsets(tid, initial);
      try {
        const extPeers = await this.getPeers(tid);
        if (extPeers && extPeers.length > 0) {
          peers = extPeers;
        }
      } catch (err) {
        console.warn(
          `Error getting peers for thread ${tid}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        // Ignore getPeers errors
      }

      if (peers.length === 0) throw new Error("No peers available for database synchronization");

      // 1. Random shuffle peers (Fisher-Yates)
      for (let i = peers.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [peers[i], peers[j]] = [peers[j]!, peers[i]!];
      }

      // Definition of the sync logic for a single peer
      // 单节点模式运行在资源受限的浏览器中。完整同步仍由循环完成，但每次只
      // 解码和写入 100 条记录，避免单个 500 条响应同时保留原始记录、区块和排序缓存。
      const pullLimit = multiPeersFlag
        ? netPullingLimit
        : Math.min(netPullingLimit, IOS_RECORD_PULL_LIMIT);

      const repairKey = "record-chain-order-repair-v2";
      let orderChecked = await this.logstore.metadata.getBool(tid, repairKey);
      // Empty databases and verified snapshots can consume forward pages
      // immediately. Legacy data still needs the initial chain check.
      const forwardStart = initial.empty || (!orderChecked && await this.historyComplete(tid));
      const checkHeads = async (peer: PeerId) => {
        await this.syncThreadHeadsFromPeer(tid, peer);
        if (!orderChecked) {
          await this.logstore.metadata.putBool(tid, repairKey, true);
          orderChecked = true;
        }
      };
      const failures: { peer: string; paged: unknown; recovery: unknown }[] = [];
      const syncFailure = (message: string) => {
        // A later timeout must not hide a schema error from an earlier attempt.
        const missing = failures.flatMap(f => [f.paged, f.recovery]).find(
          error => error instanceof Error && "code" in error && error.code === "ERR_COLLECTION_NOT_FOUND",
        );
        const cause = missing ?? failures[failures.length - 1]?.recovery;
        return Object.assign(
          new Error(cause instanceof Error ? `${message}: ${cause.message}` : message),
          { cause, failures },
        );
      };
      const syncPeer = async (
        peer: PeerId,
        offsetsToUpdate: Record<string, Head>,
      ) => {
        let success = false;
        try {
          if (await this.logstore.metadata.getBool(tid, "record-chain-has-branches")) {
            await checkHeads(peer);
            return true;
          }
          if (!orderChecked && !forwardStart) {
            await checkHeads(peer);
            if (await this.logstore.metadata.getBool(tid, "record-chain-has-branches")) return true;
            const [latestOffsets] = await this.threadOffsets(tid);
            Object.assign(offsetsToUpdate, latestOffsets);
          }
          while (true) {
            const recs = await this.getRecords(
              [peer],
              tid,
              offsetsToUpdate,
              pullLimit,
              false,
            );

            if (!Object.values(recs).some(batch => batch.records.length > 0)) {
              await checkHeads(peer);
              success = true;
              break;
            }

            await this._processPulledRecords(tid, recs);

            // Short pages can still have successors. Read until the peer returns no records.
            const [latestOffsets] = await this.threadOffsets(tid);
            const progressed = Object.entries(latestOffsets).some(([log, head]) =>
              head.id?.toString() !== offsetsToUpdate[log]?.id?.toString(),
            );
            if (!progressed) throw new Error("Database record synchronization made no progress");
            Object.assign(offsetsToUpdate, latestOffsets);
          }
        } catch (err) {
          console.warn(`Paged synchronization with peer ${peer} failed:`, err);
          try {
            // Sequence indexes can be stale. The advertised CID anchors a
            // recovery to the physical chain instead of trusting its counter.
            await checkHeads(peer);
            success = true;
          } catch (recoveryError) {
            console.warn(`Head synchronization with peer ${peer} failed:`, recoveryError);
            failures.push({ peer: peer.toString(), paged: err, recovery: recoveryError });
            success = false;
          }
        }
        return success;
      };

      // 2. Try first peer randomly
      let firstPeerSuccess = false;
      let remainingPeers: PeerId[] = [];

      for (let i = 0; i < peers.length; i++) {
        const peer = peers[i]!;
        const success = await syncPeer(peer, offsets);

        if (success) {
          firstPeerSuccess = true;
          failures.length = 0;
          remainingPeers = peers.slice(i + 1);
          break;
        } else {
          // A failed peer may have committed a prefix. Start the next peer
          // from that prefix without sleeping or re-requesting old pages.
          if (i + 1 < peers.length) [offsets] = await this.threadOffsets(tid);
        }
      }

      if (!firstPeerSuccess) throw syncFailure("Database synchronization failed on every peer");

      if (multiPeersFlag) {
        for (const peer of remainingPeers) {
          const [latestOffsets] = await this.threadOffsets(tid);
          if (!await syncPeer(peer, latestOffsets)) {
            throw syncFailure(`Database synchronization failed for peer ${peer}`);
          }
        }
      }

      // Only a pull starting without any acknowledged history can establish
      // completeness on its own. Unknown local blocks still have real heads.
      if (initial.empty) {
        const [connector] = this.getConnector(tid);
        if (connector && !connector.closed && !await this.historyComplete(tid)) {
          await this.markSnapshotComplete(tid);
        }
      }
      this.recentFullRecordPulls.set(tid.toString(), Date.now());
      return {};
    } catch (err) {
      throw err;
    } finally {
      mutex.release();
    }
  }

  /**
   * 创建日志，分配 privKey 和 pubKey
   */
  async createLog(
    id: ThreadID,
    key?: Ed25519PrivKey | Ed25519PubKey,
    identity?: PublicKey,
  ): Promise<IThreadLogInfo> {
    let privKey: PrivateKey | undefined;
    let pubKey: PublicKey;
    let peerId: PeerId;
    if (!key) {
      const keyPair = await keys.generateKeyPair("Ed25519");
      privKey = new Ed25519PrivKey(keyPair.raw);
      pubKey = keyPair.publicKey;
      peerId = peerIdFromPrivateKey(privKey);
    } else {
      if (key instanceof Ed25519PrivKey) {
        privKey = key;
        pubKey = key.publicKey;
        peerId = peerIdFromPrivateKey(key);
      } else if (key instanceof Ed25519PubKey) {
        pubKey = key;
        peerId = peerIdFromPublicKey(key);
      } else {
        throw new Error("Invalid key type.");
      }
    }
    const addr = multiaddr(`/p2p/${this.hostID}`); // 基于 hostID 生成地址
    const head: Head = {
      counter: 0,
    };
    const logInfo: IThreadLogInfo = {
      privKey,
      pubKey,
      id: peerId,
      addrs: [addr],
      managed: true,
      head: head,
    } as IThreadLogInfo;
    //标记本地log没有生成任何记录
    await this.logstore.metadata.putString(
      id,
      "local_log_no_record_flag",
      `${peerId.toString()}`,
    );
    // 将日志添加到threaddb存储
    await this.logstore.addLog(id, logInfo);
    const logIDBytes = new TextEncoder().encode(peerId.toString());
    await this.logstore.metadata.putBytes(
      id,
      identity?.toString() || "",
      logIDBytes,
    );
    return logInfo;
  }

  /**
   * 生成随机threaddb 密钥
   */
  generateRandomKey(): ThreadKey {
    return new ThreadKey(SymmetricKey.new(), SymmetricKey.new());
  }

  /**
   * Add connector for thread
   */
  addConnector(id: ThreadID, conn: Connector): void {
    this.connectors[id.toString()] = conn;
  }

  /**
   * Get connector for thread
   */
  getConnector(id: ThreadID): [Connector | null, boolean] {
    const conn = this.connectors[id.toString()];
    return [conn || null, !!conn];
  }

  /**
   * Get thread offsets and peers
   */
  async threadOffsets(
    tid: ThreadID,
    initial?: { empty: boolean },
  ): Promise<[Record<string, Head>, PeerId[]]> {
    const info = await this.logstore.getThread(tid);

    const offsets: Record<string, Head> = {};
    const addrs: TMultiaddr[] = [];

    if (initial) initial.empty = info.logs.every(log => !log.head?.id && !log.head?.counter);
    // Process all logs in thread
    for (const lg of info.logs) {
      // Check if head is known
      let has = false;

      if (lg.head?.id) {
        has = await this.isKnown(lg.head.id, tid);
      }

      if (has && lg.head) {
        offsets[lg.id.toString()] = lg.head;
        // Collect addresses
      } else {
        offsets[lg.id.toString()] = await getHeadUndef();
      }
      if (lg.addrs && lg.addrs.length > 0) {
        addrs.push(...lg.addrs);
      }
    }

    // Get unique peer IDs
    const peers = await this.uniquePeers(addrs);

    return [offsets, peers];
  }

  async updateLogsFromPeer(tid: ThreadID, peerId: PeerId): Promise<void> {
    try {
      const [client, _] = await this.getClient(peerId);
      if (!client) {
        return;
      }
      const dbClient = new DBClient(client, this.dc, this, this.logstore);
      await dbClient.scheduleUpdateLogs(tid);
    } catch (err) {
      throw new Error(
        `Getting records for thread ${tid} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 从对等点获取新的日志和记录并添加到本地存储
   *
   * @param tid threaddb ID
   * @param pid 对等点ID
   * @returns 无返回值，但会抛出错误
   */
  private async readRemoteBranch(
    tid: ThreadID,
    log: IThreadLogInfo,
    source: DBClient,
    logs: IThreadLogInfo[],
    knownHeads: Set<string> = new Set(),
    localCounter = 0,
    localHead?: CID,
  ): Promise<IThreadRecord[]> {
    const offsets: Record<string, Head> = {};
    for (const item of logs) offsets[item.id.toString()] = item.head ?? { counter: 0 };
    const lid = log.id.toString();
    let cursor = log.head?.id;
    let remaining = Number(log.head?.counter || 0);
    let usePages = Number.isSafeInteger(remaining) && remaining > 0;
    const records: IThreadRecord[] = [];
    const visited = new Set<string>();
    while (cursor && !knownHeads.has(cursor.toString())) {
      // Limit the first request to the expected delta. A stale counter never
      // ends the walk: only a matching CID or the end of the chain does.
      const delta = Number.isSafeInteger(localCounter) && localCounter > 0 && remaining > localCounter
        ? remaining - localCounter : remaining;
      const pageSize = Math.min(delta, IOS_RECORD_PULL_LIMIT);
      let page: IRecord[] = [];
      if (usePages && pageSize > 0) {
        const start = remaining - pageSize;
        // Only the page adjacent to our head has a known offset CID. Earlier
        // reverse pages are anchored by the expected last CID checked below.
        const parent = start > 0 && start === localCounter ? localHead : undefined;
        const fetchPage = async (id?: CID) => {
          offsets[lid] = { counter: start, id };
          const { req, serviceKey } = await this.buildGetRecordsRequest(tid, offsets, pageSize);
          const response = await source.getRecordsFromPeer(req, serviceKey);
          return response[lid]?.records || [];
        };
        let candidates: IRecord[];
        try {
          candidates = await fetchPage(parent);
        } catch (error) {
          // A genuine fork has no shared offset at this counter. Ask for
          // the peer's page, then verify it against the advertised chain.
          if (!parent || !/record offset is outside the committed log history|committed index scan paused/.test(String(error))) {
            throw error;
          }
          candidates = await fetchPage();
        }
        // A sequence lookup is only a hint. Accept a page whose newest CID
        // matches the predecessor independently obtained from the next page.
        if (candidates.length && candidates[candidates.length - 1]!.cid().toString() === cursor.toString()) {
          page = candidates;
        } else {
          usePages = false;
        }
      }
      if (page.length === 0) page = [await this.getRecord(tid, cursor)];
      for (let i = page.length - 1; i >= 0; i--) {
        const record = page[i]!;
        const cid: string = record.cid().toString();
        if (cid !== cursor?.toString() || visited.has(cid)) throw new Error("Invalid remote database record chain");
        visited.add(cid);
        records.push(newRecord(record, tid, log.id));
        cursor = record.prevID();
        remaining--;
        if (cursor && knownHeads.has(cursor.toString())) break;
      }
    }
    return records.reverse();
  }

  private async syncThreadHeadsFromPeer(
    tid: ThreadID,
    peer: PeerId | null,
    client?: DBClient,
  ): Promise<void> {
    let source = client;
    if (!source) {
      if (!peer) throw new Error("A peer-id is required to request log heads");
      const [connection] = await this.getClient(peer);
      if (!connection) throw new Error("No connection available for log heads");
      source = new DBClient(connection, this.dc, this, this.logstore);
    }
    const logs = await source.getLogs(tid);
    for (const log of logs) {
      const remote = log.head;
      if (!remote?.id?.toString()) continue;
      const remoteId = remote.id.toString();
      const marker = `/applied-remote-head/${log.id}/${remoteId}`;
      const local = await this.currentHead(tid, log.id);
      if (local.id?.toString() !== remoteId) {
        if (await this.logstore.metadata.getBool(tid, marker)) continue;
        const branchKey = `/last-applied-remote-head/${log.id}`;
        const previousBranch = await this.logstore.metadata.getString(tid, branchKey);
        const localCid = local.id?.toString();
        const knownHeads = new Set<string>();
        if (localCid) knownHeads.add(localCid);
        if (previousBranch) knownHeads.add(previousBranch);
        const chain = await this.readRemoteBranch(tid, log, source, logs, knownHeads, local.counter, local.id);
        const parent = chain[0]?.value().prevID()?.toString();
        if (parent === localCid && chain.length > 0) {
          for (let i = 0; i < chain.length; i += IOS_RECORD_PULL_LIMIT) {
            const records = chain.slice(i, i + IOS_RECORD_PULL_LIMIT).map(entry => entry.value());
            await this.putRecords(tid, log.id, records, undefined);
          }
        } else {
          // Merge an independently linked history without replacing the local
          // head. Subsequent pulls only replay descendants of its last CID.
          const [connector, connected] = this.getConnector(tid);
          if (!connected || !connector) throw new Error("Missing connector for database branch recovery");
          const readKey = connector.threadKey?.read();
          if (!readKey) throw new Error("Missing database read key");
          const logKey = await this.logVerificationKey(tid, log.id);
          for (let i = 0; i < chain.length; i += IOS_RECORD_PULL_LIMIT) {
            const batch = chain.slice(i, i + IOS_RECORD_PULL_LIMIT);
            for (const entry of batch) {
              const value = entry.value();
              const block = await value.getBlock(this.bstore);
              const signatureError = await value.verify(logKey);
              if (signatureError) throw signatureError;
              const event = block instanceof Event ? block : await EventFromNode(block as Node);
              const identity = await KeyConverter.publicFromBytes<Ed25519PubKey>(value.pubKey());
              const invalid = await connector.validateNetRecordBody(await event.getBody(this.bstore, readKey), identity);
              if (invalid) throw invalid;
            }
            const invalid = await connector.handleNetRecords(batch);
            if (invalid) throw invalid;
          }
          await this.logstore.metadata.putBool(tid, "record-chain-has-branches", true);
          await this.logstore.metadata.putString(tid, branchKey, remoteId);
          await this.logstore.metadata.putBool(tid, marker, true);
          continue;
        }
      }
      // Both the advertised counter and CID identify this checkpoint. Keep
      // local writes made while the remote chain was being fetched.
      const counter = Number(remote.counter);
      if (!Number.isSafeInteger(counter) || counter < 0) throw new Error("Invalid database log counter");
      const mutex = this.getMutexForThread(tid.toString());
      await mutex.acquire();
      try {
        const head = await this.currentHead(tid, log.id);
        if (head.id?.toString() !== remoteId) throw new Error("Database log head changed during recovery");
        if (head.counter !== counter) await this.logstore.headBook.setHead(tid, log.id, { id: head.id, counter }, head);
      } finally {
        mutex.release();
      }
    }
  }

  async updateRecordsFromPeer(
    tid: ThreadID,
    peerId: PeerId | null,
    client?: DBClient,
  ): Promise<void> {
    const mutex = this.getRecordSyncMutex(tid.toString());
    await mutex.acquire();
    try {
      if (await this.logstore.metadata.getBool(tid, "record-chain-has-branches")) {
        await this.syncThreadHeadsFromPeer(tid, peerId, client);
        return;
      }
      const isIOS =
        typeof navigator !== "undefined" &&
        /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const lastFullPullAt = this.recentFullRecordPulls.get(tid.toString());
      if (client && isIOS && lastFullPullAt && Date.now() - lastFullPullAt < 15_000) {
        return;
      }
      const pullLimit = isIOS
        ? Math.min(netPullingLimit, IOS_RECORD_PULL_LIMIT)
        : netPullingLimit;

      while (true) {
        // 每批重新读取 offset，确保下一批从已写入的位置继续。
        const [offsets] = await this.threadOffsets(tid);
        const { req, serviceKey } = await this.buildGetRecordsRequest(
          tid,
          offsets,
          pullLimit,
        );
        let recs: Record<string, PeerRecords> = {};
        if (client) {
          recs = await this.getRecordsWithDbClient(client, req, serviceKey);
        } else {
          if (!peerId) {
            throw new Error("A peer-id is required to request records");
          }
          // 从对等点获取记录
          recs = await this.getRecordsFromPeer(peerId, req, serviceKey);
        }
        if (!Object.values(recs).some(batch => batch.records.length > 0)) break;
        // 处理接收到的记录
        const entries = Object.entries(recs);
        for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
          const [lidStr, rs] = entries[entryIndex]!;
          try {
            // 将字符串ID转换为PeerId对象
            const lid = peerIdFromString(lidStr);

            // 将记录添加到本地存储
            await this.putRecords(tid, lid, rs.records, rs.counter);

            // 每处理一个日志后让出控制权
            await new Promise((resolve) => setTimeout(resolve, 0));
          } catch (err) {
            throw new Error(
              `Putting records from log ${lidStr} (thread ${tid}) failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

        const [latestOffsets] = await this.threadOffsets(tid);
        const progressed = Object.entries(latestOffsets).some(([log, head]) =>
          head.id?.toString() !== offsets[log]?.id?.toString(),
        );
        if (!progressed) throw new Error("Database record synchronization made no progress");
      }
      await this.syncThreadHeadsFromPeer(tid, peerId, client);
    } catch (err) {
      try {
        await this.syncThreadHeadsFromPeer(tid, peerId, client);
        return;
      } catch (recoveryError) {
        err = recoveryError;
      }
      throw new Error(
        `Getting records for thread ${tid} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      mutex.release();
    }
  }

  /**
   * 从特定对等点获取记录
   * 注意: 这是一个假设的实现，需要根据你的实际gRPC客户端实现来调整
   */
  async getRecordsFromPeer(
    peerId: PeerId,
    req: any,
    serviceKey: SymKey,
  ): Promise<Record<string, PeerRecords>> {
    try {
      const [client, _] = await this.getClient(peerId);
      if (!client) {
        return {};
      }
      const dbClient = new DBClient(client, this.dc, this, this.logstore);
      return await dbClient.getRecordsFromPeer(req, serviceKey);
    } catch (err) {
      console.warn("getRecordsFromPeer error:", err);
      throw err;
    }
  }

  async getRecordsWithDbClient(
    dbClient: DBClient,
    req: any,
    serviceKey: SymKey,
  ): Promise<Record<string, PeerRecords>> {
    try {
      const recs = await dbClient.getRecordsFromPeer(req, serviceKey);
      return recs;
    } catch (err) {
      console.warn("getRecordsFromPeer error:", err);
      throw err;
    }
  }

  private async logVerificationKey(tid: ThreadID, lid: PeerId): Promise<PublicKey> {
    const key = lid.publicKey ?? await this.logstore.keyBook.pubKey(tid, lid);
    if (!key || !peerIdFromPublicKey(key).equals(lid)) {
      throw new Error("Missing or mismatched database log public key");
    }
    return key;
  }

  /**
   * Add records to a thread
   */
  async putRecords(
    tid: ThreadID,
    lid: PeerId,
    recs: IRecord[],
    counter: number | undefined,
  ): Promise<void> {
    if (!recs.length) return;
    const cacheKey = tid.toString() + ":" + lid.toString();
    if (!this.knownLogs.has(cacheKey)) {
      if (!await this.logstore.keyBook.pubKey(tid, lid)) {
        const pubKey = await this.logVerificationKey(tid, lid);
        const first = recs[0]!;
        await first.getBlock(this.bstore);
        const invalid = await first.verify(pubKey);
        if (invalid) throw invalid;
        await this.logstore.addLog(tid, { id: lid, pubKey, addrs: [], managed: false });
      }
      this.knownLogs.add(cacheKey);
    }

    const [chain, head] = await this.loadRecords(tid, lid, recs, counter);

    if (chain.length === 0) {
      return;
    }
    await this.withThreadWriteLock(tid, async () => {
      // Preparation can fetch blocks over the network. Re-read the head under
      // the write lock so local appends and counter corrections are preserved.
      let previous = await this.currentHead(tid, lid);
      if (previous.id?.toString() !== head.id?.toString()) {
        const applied = chain.findIndex(entry => entry.value().cid().equals(previous.id));
        if (applied < 0) throw new Error("Database log head changed during record preparation");
        chain.splice(0, applied + 1);
      }

      const [connector, appConnected] = this.getConnector(tid);
      let identity: Ed25519PubKey;
      let readKey: SymmetricKey | null = null;
      let validate = false;

      if (appConnected) {
        const symKey = await this.logstore.keyBook.readKey(tid);
        if (symKey) {
          readKey = SymmetricKey.fromSymKey(symKey);
        }
        if (readKey) {
          validate = true;
        }
      }

      // 处理记录链，每3条记录让出一次控制权
      for (let recordIndex = 0; recordIndex < chain.length; recordIndex++) {
        const record = chain[recordIndex]!;

        if (validate) {
          // Validate the record
          const block = await record.value().getBlock(this.bstore);

          let event: Event;
          if (block instanceof Event) {
            event = block;
          } else {
            event = (await EventFromNode(block as Node)) as Event;
          }

          const dbody = await event.getBody(
            this.bstore,
            readKey ? readKey : undefined,
          );

          identity = await KeyConverter.publicFromBytes<Ed25519PubKey>(
            record.value().pubKey(),
          );

          const validationError = await connector!.validateNetRecordBody(dbody, identity);
          if (validationError) throw validationError;
        }

        const rCid = record.value().cid();
        if (!rCid) throw new Error("Cannot acknowledge record without CID");
        // Apply the business event before acknowledging this record.
        if (appConnected) {
          const applicationError = await connector!.handleNetRecord(record);
          if (applicationError) throw applicationError;
        }

        await this.bstore.put(record.value().cid(), record.value().data());
        const next = { id: rCid, counter: previous.counter + 1 };
        await this.logstore.headBook.setHead(tid, lid, next, previous);
        previous = next;

        // 每处理2条记录让出主线程，进一步提高响应性
        if (recordIndex % 2 === 0 && recordIndex > 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
    });
  }

  /**
   * Load records from a thread
   */
  async loadRecords(
    tid: ThreadID,
    lid: PeerId,
    recs: IRecord[],
    counter: number | undefined,
  ): Promise<[IThreadRecord[], Head]> {
    if (recs.length === 0) {
      throw new Error("Cannot load empty record chain");
    }

    const head = await this.currentHead(tid, lid);

    const last = recs[recs.length - 1]!;
    if (last.cid().toString() === head.id?.toString() || last.cid().toString() === "") {
      return [[], head];
    }
    if (counter === head.counter && head.id) {
      throw new Error("Database record CID differs at the acknowledged counter");
    }
    if (counter !== undefined && counter < head.counter) return [[], head];

    const supplied = new Map(recs.map(record => [record.cid().toString(), record]));
    const chain: IRecord[] = [];
    const visited = new Set<string>();
    const headCid = head.id?.toString();
    let cursor: CID | undefined = last.cid();
    while (cursor && cursor.toString() !== "" && cursor.toString() !== headCid) {
      const key: string = cursor.toString();
      if (visited.has(key)) throw new Error("Cycle in database record chain");
      visited.add(key);
      const record: IRecord = supplied.get(key) || await this.getRecord(tid, cursor);
      if (!record.cid().equals(cursor)) throw new Error("Database record CID mismatch");
      chain.push(record);
      cursor = record.prevID();
    }
    if (headCid && cursor?.toString() !== headCid) {
      throw new Error("Database record chain does not extend the acknowledged head");
    }
    if (chain.length === 0) return [[], head];

    // Prepare thread records in the right order
    const tRecords: ThreadRecord[] = [];
    const logKey = await this.logVerificationKey(tid, lid);

    for (let i = chain.length - 1; i >= 0; i--) {
      const r = chain[i]!;

      // Get and cache blocks
      const block = await r.getBlock(this.bstore);
      const invalid = await r.verify(logKey);
      if (invalid) throw invalid;
      let event: IThreadEvent;
      if (block instanceof Event) {
        event = block;
      } else {
        event = await EventFromNode(block as Node);
      }

      const header = await event.getHeader(this.bstore);
      const body = await event.getBody(this.bstore);

      // Store internal blocks
      await this.addMany([event, header, body]);
      tRecords.push(newRecord(r, tid, lid) as ThreadRecord);
    }
    return [tRecords, head];
  }

  /**
   * Check if a record exists
   */
      async isKnown(rec: CID, tid?: ThreadID): Promise<boolean> {
      const has = await this.bstore.has(rec);
      if (has) {
        return true;
      }
      
      if (tid) {
        try {
          const preKey = `/preloaded_head/${rec.toString()}`;
          const isPreloaded = await this.logstore.metadata.getBool(tid, preKey);
          if (isPreloaded) {
            console.log(`[isKnown] Hit preloaded_head in metadata for ${preKey}`);
            return true;
          }
        } catch (err) {
          // ignore
        }
      }
      return false;
    }

    /**
     * 获取记录
     * 从给定的threaddb 和CID获取记录
     *
     * @param ctx 上下文
     * @param id threaddb ID
     * @param rid 记录CID
   * @returns 检索到的记录
   * @throws 如果无法获取服务密钥或记录
   */
  async getRecord(id: ThreadID, rid: CID, signal?: AbortSignal): Promise<IRecord> {
    // 从存储中获取服务密钥
    const serviceKey = await this.logstore.keyBook.serviceKey(id);

    // 检查服务密钥是否存在
    if (!serviceKey) {
      throw new Error("A service-key is required to get records");
    }

    const sk = SymmetricKey.fromSymKey(serviceKey);
    // 使用CBOR获取记录
    return await GetRecord(this.dagService, rid, sk, false, signal);
  }
  /**
   * Set a thread log checkpoint
   */
  async setThreadLogPoint(
    tid: ThreadID,
    lid: PeerId,
    counter: number,
    rcid: CID,
  ): Promise<void> {
    // Only store checkpoints at multiples of 10000
    if (counter % 10000 !== 0) {
      return;
    }
    // Create key for checkpoint
    const key = `${lid.toString()}/${counter}`;

    // Store checkpoint
    await this.logstore.metadata.putBytes(tid, key, rcid.bytes);
  }

  /**
   * Get the current head of a log
   */
  async currentHead(tid: ThreadID, lid: PeerId): Promise<Head> {
    const heads = await this.logstore.headBook.heads(tid, lid);

    if (heads.length > 0) {
      return heads[0]!;
    } else {
      return await getHeadUndef();
    }
  }
  /**
   * Extract unique peer IDs from addresses
   */
  async uniquePeers(addrs: TMultiaddr[]): Promise<PeerId[]> {
    const peerMap = new Map<string, PeerId>();

    for (const addr of addrs) {
      try {
        const [pid, callable] = await this.callablePeer(addr);

        if (!callable) {
          continue;
        }

        peerMap.set(pid.toString(), pid);
      } catch (err) {
        // Skip addresses that can't be parsed
      }
    }

    return Array.from(peerMap.values());
  }

  /**
   * Extract peer ID from multiaddress and check if callable
   */
  async callablePeer(addr: TMultiaddr): Promise<[PeerId, boolean]> {
    const p = getPeerIdString(addr);
    if (!p) {
      throw new Error("Address does not contain peer ID");
    }

    const pid = peerIdFromString(p);

    // Don't call ourselves
    if (pid.toString() === this.hostID) {
      return [pid, false];
    }
    return [pid, true];
  }

  /**
   * 从指定对等点获取记录
   */
  async getRecords(
    peers: PeerId[],
    tid: ThreadID,
    offsets: Record<string, { id?: CID; counter: number }>,
    limit: number,
    multiPeersFlag: boolean = false,
  ): Promise<Record<string, PeerRecords>> {
    try {
      // 构建请求
      const { req, serviceKey } = await this.buildGetRecordsRequest(
        tid,
        offsets,
        limit,
      );

      // 创建记录收集器
      // A single peer already returns a sorted page. No merge, second copy
      // or per-ten-record timer is needed for the login path.
      let singlePage: Record<string, PeerRecords> | undefined;
      const recordCollector = new RecordCollector();
      let successCount = 0;

      const maxConcurrency = multiPeersFlag ? 3 : 1;
      const peerQueue = [...peers];
      let stopProcessing = false;

      const processPeer = async (peerId: PeerId) => {
        if (stopProcessing) return;

        // 这里的 try-catch 去掉，让错误向上传递给 worker 用于重试
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            reject(new Error(`Timeout getting records from peer ${peerId}`));
          }, 900000);

          (async () => {
            try {
              const [client, err] = await this.getClient(peerId);
              if (!client) {
                throw new Error(
                  `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
              const dbClient = new DBClient(
                client,
                this.dc,
                this,
                this.logstore,
              );
              const records = await dbClient.getRecordsFromPeer(
                req,
                serviceKey,
              );

              successCount++;
              if (peers.length === 1) {
                singlePage = records;
                return;
              }
              if (records) {
                for (const [logId, rs] of Object.entries(records)) {
                  await recordCollector.batchUpdate(logId, rs);
                }
              }
            } catch (err) {
              throw err;
            }
          })()
            .then(() => resolve())
            .catch((err) => reject(err))
            .finally(() => clearTimeout(timeout));
        });

        if (!multiPeersFlag) {
          stopProcessing = true;
        }
      };

      // 启动并发工作线程
      const workers = Array(Math.min(peers.length, maxConcurrency))
        .fill(null)
        .map(async () => {
          while (peerQueue.length > 0 && !stopProcessing) {
            const peerId = peerQueue.shift();
            if (peerId) {
              // 逻辑调整：不再重试，失败直接处理下一个节点
              try {
                await processPeer(peerId);
              } catch (err) {
                const pidStr = peerId.toString().slice(0, 8);
                console.warn(
                  `[getRecords] Peer ${pidStr} 失败，跳过不重试:`,
                  err,
                );
              }

              if (peerQueue.length) await new Promise((resolve) => setTimeout(resolve, 0));
            }
          }
        });

      await Promise.all(workers);

      // 如果所有节点都失败了，抛出错误而不是返回空结果
      if (successCount === 0 && peers.length > 0) {
        throw new Error("Failed to get records from all peers");
      }

      return singlePage ?? recordCollector.list();
    } catch (err) {
      throw err;
    }
  }

  /**
   * 构建获取记录的请求
   */
  async buildGetRecordsRequest(
    tid: ThreadID,
    offsets: Record<string, Head>,
    limit: number,
  ): Promise<{ req: net_pb.pb.IGetRecordsRequest; serviceKey: SymKey }> {
    try {
      // 从存储中获取服务密钥
      const serviceKey = await this.logstore.keyBook.serviceKey(tid);

      if (!serviceKey) {
        throw new Error("A service-key is required to request records");
      }

      // 创建日志条目
      const logs = Object.entries(offsets).map(([logId, offset]) => {
        const pbLog: net_pb.pb.GetRecordsRequest.Body.ILogEntry = {
          logID: PeerIDConverter.toBytes(logId),
          limit: limit,
          counter: offset.counter,
          offset: offset.id
            ? CidConverter.toBytes(offset.id)
            : new Uint8Array(),
        };
        return pbLog;
      });

      // 构建请求体
      const body: net_pb.pb.GetRecordsRequest.IBody = {
        threadID: ThreadIDConverter.toBytes(tid.toString()),
        serviceKey: serviceKey.raw,
        logs: logs,
      };

      // 创建请求
      const req = new net_pb.pb.GetRecordsRequest();
      req.body = body;
      return { req, serviceKey };
    } catch (err) {
      console.warn("buildGetRecordsRequest error:", err);
      throw err;
    }
  }

  /**
   * 连接应用到指定threaddb
   * @param app 应用程序对象
   * @param id threaddb ID
   * @returns 返回一个应用连接器
   * @throws 如果验证失败或获取threaddb 信息出错则抛出异常
   */
  async connectApp(app: App, id: ThreadID): Promise<Connector> {
    // 验证threaddb ID
    if (!id.isDefined()) {
      throw new Error("Invalid thread ID");
    }
    // 获取threaddb信息
    let info;
    try {
      info = await this.getThreadWithAddrs(id);
    } catch (err) {
      throw new Error(
        `Error getting thread ${id.toString()}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // 创建应用连接器
    let con;
    try {
      con = new Connector(this, app, info);
    } catch (err) {
      throw new Error(
        `Error making connector ${id.toString()}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // 添加连接器到网络
    this.addConnector(id, con);
    // Queue references only. Opening a local DB never waits for a peer.
    try {
      await this.restorePendingPushes(id, info.logs);
    } catch (err) {
      console.warn("Could not load pending ThreadDB pushes", err);
    }
    return con;
  }

  /**
   * 获取线程的所有日志
   * 返回线程的日志列表和线程信息
   *
   * @param tid 线程ID
   * @returns 日志数组和线程信息
   */
  async getPbLogs(tid: ThreadID, forSnapshot = false): Promise<[net_pb.pb.ILog[], IThreadInfo]> {
    try {
      // 从存储中获取线程信息
      const info = await this.logstore.getThread(tid, forSnapshot);
      // Read the heads first. Any local record they include has either been
      // applied or still has its marker in the same store as the head.
      if (forSnapshot && (await this.logstore.headBook.pendingApplications(tid)).length) {
        throw new Error("Snapshot deferred until local records are applied");
      }

      // 创建日志数组
      const logs: net_pb.pb.ILog[] = [];

      // 将每个日志信息转换为protobuf格式
      for (const logInfo of info.logs) {
        logs.push(await logToProto(logInfo));
      }
      return [logs, info];
    } catch (err) {
      throw new Error(
        `Failed to get logs for thread ${tid}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 预加载日志到线程
   * 浏览器兼容版本
   *
   * @param tid 线程ID
   * @param logs 协议缓冲区日志数组
   */
  async preLoadLogs(tid: ThreadID, logs: net_pb.pb.Log[]): Promise<boolean> {
    try {
      // 创建一个与日志数组相同长度的ThreadLogInfo数组
      const lgs: IThreadLogInfo[] = [];

      // 遍历并转换每个日志
      for (let i = 0; i < logs.length; i++) {
        lgs.push(await logFromProto(logs[i]!));
      }
      // 调用创建外部日志的方法
      return await this.createExternalLogsIfNotExistForPreload(tid, lgs);
    } catch (err) {
      throw new Error(
        `Failed to preload logs: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 创建外部日志（如果不存在）
   * 创建的日志将使用未定义CID作为当前头部
   * 此方法是线程安全的
   *
   * @param tid 线程ID
   * @param logs 日志信息数组
   */
  async createExternalLogsIfNotExist(
    tid: ThreadID,
    logs: IThreadLogInfo[],
  ): Promise<void> {
    const mutex = this.getMutexForThread(tid.toString());
    await mutex.acquire();
    try {
      for (const log of logs) {
        try {
          const heads = await this.logstore.headBook.heads(tid, log.id);

          if (heads.length === 0) {
            log.head = await getHeadUndef();
            await this.logstore.addLog(tid, log);
          } else {
            try {
              // 更新地址
              await this.logstore.getLog(tid, log.id);
            } catch (err) {
              //日志不存在,进行添加
              await this.logstore.addLog(tid, log);
            }
            await this.logstore.addrBook.addAddrs(
              tid,
              log.id,
              log.addrs,
              PermanentAddrTTL,
            );
          }
        } catch (err) {
          continue;
        }
      }
    } finally {
      mutex.release();
    }
  }

  /**
   * 预加载时创建外部日志（如果不存在）
   * 浏览器兼容版本
   *
   * @param tid 线程ID
   * @param logs 日志信息数组
   */
  async createExternalLogsIfNotExistForPreload(
    tid: ThreadID,
    logs: IThreadLogInfo[],
  ): Promise<boolean> {
    let fresh = logs.length > 0;
    const mutex = this.getMutexForThread(tid.toString());
    await mutex.acquire();
    try {
      for (const log of logs) {
        try {
          const heads = await this.logstore.headBook.heads(tid, log.id);
          if (heads.length === 0) {
            await this.logstore.addLog(tid, log);
            // 写入预加载的免拉标记，避免全量重拉前面的区块历史
            if (log.head?.id) {
              await this.logstore.metadata.putBool(
                tid,
                `/preloaded_head/${log.head.id.toString()}`,
                true
              );
            }
          } else {
            fresh = false;
            await this.logstore.addrBook.addAddrs(
              tid,
              log.id,
              log.addrs,
              PermanentAddrTTL,
            );
          }
        } catch (err: any) {
          if (err.code !== "HEAD_CONFLICT") throw err;
          fresh = false;
          // A competing tab committed the same log first. Keep its head.
          await this.logstore.addrBook.addAddrs(tid, log.id, log.addrs, PermanentAddrTTL);
        }
      }
      return fresh;
    } finally {
      mutex.release();
    }
  }

  /**
   * 创建新的记录
   *
   * @param id threadID
   * @param body 节点内容
   * @param options 选项
   * @returns 创建的threaddb记录
   */
  async createRecord(
    id: ThreadID,
    body: IPLDNode,
    options: { token?: ThreadToken; apiToken?: Token; apply?: () => Promise<void> } = {},
  ): Promise<IThreadRecord> {
    const committed = await this.withThreadWriteLock(id, async () => {
      if (this.context.publicKey === undefined) {
        throw new Error("No identity provided for creating record");
      }
      const identity = this.context.publicKey;
      const [con, ok] = this.getConnectorProtected(id, options.apiToken);
      if (!ok) {
        throw new Error("Cannot create record: thread in use");
      }
      if (con) {
        const validationError = await con.validateNetRecordBody(body, identity as Ed25519PubKey);
        if (validationError) throw validationError;
      }

      const lg = await this.getOrCreateLog(id, identity);
      for (let attempt = 0; attempt < 3; attempt++) {
        const expectedHead = await this.currentHead(id, lg.id);
        const r = await this.newRecord(id, lg, body, identity, expectedHead);
        const tr = newRecord(r, id, lg.id);
        const nextHead: Head = {
          id: tr.value().cid(),
          counter: expectedHead.counter + 1,
        };
        try {
          await this.logstore.headBook.setHead(id, lg.id, nextHead, expectedHead, !!this.server, !!options.apply);
        } catch (error: any) {
          if (error?.code === "HEAD_CONFLICT") continue;
          throw error;
        }
        if (this.server) {
          await this.pushRecord(id, lg.id, tr.value(), nextHead.counter);
        }
        return tr;
      }
      throw new Error("Database log head changed while creating a record");
    });
    // Dispatch outside the thread lock. A failed reducer or interrupted tab
    // leaves the exact CID available for replay, even after a remote ACK.
    if (options.apply) {
      await options.apply();
      try {
        await this.logstore.headBook.acknowledgeApplication(
          id, committed.logID(), committed.value().cid().toString(),
        );
      } catch (error) {
        // The document is already committed. Replaying its revision is safe.
        console.warn("Could not clear applied ThreadDB record", error);
      }
    }
    return committed;
  }

  async restorePendingApplications(id: ThreadID, connector: Connector): Promise<void> {
    const pending = await this.logstore.headBook.pendingApplications(id);
    for (const { logId, head } of pending) {
      if (connector.closed || this.getConnector(id)[0] !== connector) return;
      if (!head.id) throw new Error("Missing pending application CID");
      const lid = peerIdFromString(logId);
      const record = await this.getRecord(id, head.id);
      if (!head.id.equals(record.cid())) throw new Error("Pending application CID mismatch");
      await record.getBlock(this.bstore);
      const invalid = await record.verify(await this.logVerificationKey(id, lid));
      if (invalid) throw invalid;
      if (connector.closed || this.getConnector(id)[0] !== connector) return;
      const failure = await connector.handleNetRecord(newRecord(record, id, lid));
      if (failure) throw failure;
      await this.logstore.headBook.acknowledgeApplication(id, lid, head.id.toString());
    }
  }

  /**
   * 获取或创建当前身份的日志
   */
  async getOrCreateLog(
    id: ThreadID,
    identity: PublicKey,
  ): Promise<IThreadLogInfo> {
    // 默认使用当前主机身份，如果未提供
    if (!identity) {
      throw new Error("No identity provided");
    }

    // 尝试获取此身份的现有日志ID
    const lidb = await this.logstore.metadata.getBytes(id, identity.toString());

    // 检查旧式"自有"日志
    if (!lidb && identity.equals(this.context.publicKey)) {
      const thrd = await this.logstore.getThread(id);
      const ownLog = thrd.getFirstPrivKeyLog();
      if (ownLog) {
        return ownLog;
      }
    } else if (lidb) {
      // 获取现有日志
      const lidbstr = new TextDecoder().decode(lidb);
      const lid = peerIdFromString(lidbstr);
      return this.logstore.getLog(id, lid);
    }

    // 创建新日志，如果不存在
    return this.createLog(id, undefined, identity);
  }

  /**
   * 创建新记录
   */
  async newRecord(
    id: ThreadID,
    lg: IThreadLogInfo,
    body: IPLDNode,
    identity: PublicKey,
    head?: Head,
  ): Promise<IRecord> {
    // 获取threaddb 服务密钥
    const serviceKey = await this.logstore.keyBook.serviceKey(id);
    if (!serviceKey) {
      throw new Error("No service key for thread");
    }
    if (!this.context.publicKey) {
      throw new Error("No identity provided for creating record");
    }
    const currentHead = head ?? await this.currentHead(id, lg.id);
    // 创建事件
    const sk = SymmetricKey.fromSymKey(serviceKey);
    const readKey = await this.logstore.keyBook.readKey(id);
    const rk = readKey ? SymmetricKey.fromSymKey(readKey) : null;
    if (!rk) {
      throw new Error("No read key for thread");
    }
    // CreateEvent persists the event, header and body before returning.
    const event = await CreateEvent(this.bstore, body as Node, rk);
    const rec = await CreateRecord(this.bstore, {
      block: event,
      prev: currentHead.id,
      key: lg.privKey as Ed25519PrivKey,
      pubKey: this.context.publicKey, //这里不需要用lg.pubKey,因为不用record的pubkey来验证身份,而是用log的pubkey来验证身份,这里主要是为了表明是谁创建的record
      serviceKey: sk,
    } as CreateRecordConfig);

    return rec;
  }

  /** Resume only the current open thread, without initiating a full edge exchange. */
  async resumePendingPushes(tid: ThreadID): Promise<number> {
    const [connector] = this.getConnector(tid);
    const owner = this.context.publicKey;
    const check = () => {
      if (!connector || connector.closed || this.getConnector(tid)[0] !== connector ||
          this.context.publicKey !== owner || !this.server)
        throw new Error("ThreadDB connection changed or unavailable");
    };
    check();
    const info = await this.logstore.getThread(tid);
    check();
    return this.restorePendingPushes(tid, info.logs, check);
  }

  private async restorePendingPushes(
    tid: ThreadID, logs: IThreadLogInfo[], check?: () => void,
  ): Promise<number> {
    if (!this.server) return 0;
    const local = new Map(logs.filter(log => log.privKey || log.managed)
      .map(log => [log.id.toString(), log.id]));
    if (local.size === 0) return 0;
    const pending = await this.logstore.headBook.pendingPushes(tid);
    check?.();
    let count = 0;
    for (const { logId, head } of pending) {
      const lid = local.get(logId);
      if (!lid || !head.id) continue;
      count++;
      this.queuePush(tid, lid, head.id, head.counter);
    }
    if (this.pushQueue.size) this.startPushWorker();
    return count;
  }

  private queuePush(tid: ThreadID, lid: PeerId, cid: CID, counter: number, rec?: IRecord) {
    const logKey = tid.toString() + "/" + lid.toString();
    const key = logKey + "/" + cid.toString();
    if (this.pushKeys.has(key)) return;
    this.pushKeys.add(key);
    this.insertPush({ tid, lid, rec, cid, key, logKey, counter, attempts: 0, nextAttemptAt: 0 });
  }

  private insertPush(item: PendingPush) {
    let queue = this.pushQueue.get(item.logKey);
    if (!queue) {
      queue = [];
      this.pushQueue.set(item.logKey, queue);
    }
    // Appends are ordered in the common case. A retry or a recovered
    // predecessor is inserted before its children.
    let at = queue.length;
    while (at > 0 && queue[at - 1].counter > item.counter) at--;
    queue.splice(at, 0, item);
  }

  // 启动队列处理任务（只需调用一次）
  private startPushWorker() {
    if (this.pushWorkerStarted) return;
    this.pushWorkerStarted = true;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    const loop = async () => {
      while (this.pushQueue.size > 0) {
        try {
          const now = Date.now();
          // Only inspect the first task of each log. Rotate the selected
          // log so a backlog cannot monopolize the worker.
          let item: PendingPush | undefined;
          let nextAttemptAt = Infinity;
          for (const [key, queue] of this.pushQueue) {
            const due = queue[0].nextAttemptAt;
            if (due <= now) {
              item = queue.shift();
              this.pushQueue.delete(key);
              if (queue.length) this.pushQueue.set(key, queue);
              break;
            }
            nextAttemptAt = Math.min(nextAttemptAt, due);
          }
          if (!item) {
            await sleep(Math.min(1000, Math.max(1, nextAttemptAt - now)));
            continue;
          }

          try {
            if (item.counter === 1) {
              await this.logstore.metadata.putString(
                item.tid,
                "local_log_no_record_flag",
                "",
              );
            }
            if (!item.rec) {
              const key = await this.logstore.keyBook.serviceKey(item.tid);
              if (!key) throw new Error("Missing service key for pending push");
              const record = await GetRecord(this.dagService, item.cid, SymmetricKey.fromSymKey(key), true);
              if (record.cid().toString() !== item.cid.toString()) {
                throw new Error("Pending record CID mismatch");
              }
              item.rec = record;
            }
            await this._doPushRecord(item.tid, item.lid, item.rec, item.counter);
            try {
              await this.logstore.headBook.acknowledgePush(item.tid, item.lid, item.cid.toString());
            } catch (err) {
              // A lost local ACK can only cause an idempotent replay.
              console.warn("Could not clear confirmed ThreadDB push", err);
            }
            this.pushKeys.delete(item.key);
          } catch (err) {
            item.attempts += 1;
            if (item.attempts < 6) {
              const retryDelay = Math.min(30_000, 500 * 2 ** (item.attempts - 1));
              item.nextAttemptAt = Date.now() + retryDelay;
              this.insertPush(item);
              console.warn(
                `pushRecord failed, retry ${item.attempts}/5 in ${retryDelay}ms:`,
                err,
              );
            } else {
              this.pushKeys.delete(item.key);
              console.warn("Push deferred until ThreadDB reopen or sync", err);
            }
          }
        } catch (err) {
          console.warn("push worker crashed:", err);
          await sleep(500);
        }
      }
    };

    loop().catch((err) => {
      console.warn("push worker stopped unexpectedly:", err);
    }).finally(() => {
      this.pushWorkerStarted = false;
      if (this.pushQueue.size > 0) this.startPushWorker();
    });
  }

  // 原始推送逻辑，供队列消费
  private async _doPushRecord(
    tid: ThreadID,
    lid: PeerId,
    rec: IRecord,
    counter: number,
  ): Promise<void> {
    try {
      const peers = await this.getPeers(tid);
      if (!peers) throw new Error(`No peers for thread ${tid}`);
      let lastError: unknown = null;
      let pushed = false;
      for (const p of peers) {
        if (!p || p.toString() === "") continue;
        let dbClient: DBClient | null = null;
        try {
          const [client, _] = await this.getClient(p);
          if (!client) continue;
          dbClient = new DBClient(client, this.dc, this, this.logstore);
          await dbClient.pushRecordToPeer(tid, lid, rec, counter);
          pushed = true;
          break; // 推送成功，退出循环
        } catch (err) {
          lastError = err;
          if (
            err instanceof Error &&
            dbClient &&
            err.message === Errors.ErrLogNotFound.message
          ) {
            try {
              await this.context.dbManager?.addLogToThreadStart(null, tid, lid);
              const err = await dbClient.pushLogToPeer(tid, lid, rec);
              if (err) {
                console.warn(
                  "Failed to push log after adding to thread:",
                  err,
                );
              } else {
                await dbClient.pushRecordToPeer(tid, lid, rec, counter);
                pushed = true;
                break; // 推送成功，退出循环
              }
            } catch (err) {
              lastError = err;
              console.warn(
                "Failed to create transfer stream for pushing log:", err);
            }
          }
        }
      }
      if (!pushed) {
        throw lastError || new Error(`No reachable peers for thread ${tid}`);
      }
    } catch (err) {
      throw new Error(
        `Failed to push record: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 推送记录到日志地址和threaddb 主题
   * @param tid threaddb ID
   * @param lid 对等点ID
   * @param rec 记录对象
   * @param counter 计数器
   */
  async pushRecord(
    tid: ThreadID,
    lid: PeerId,
    rec: IRecord,
    counter: number,
  ): Promise<void> {
    this.queuePush(tid, lid, rec.cid(), counter, rec);
    this.startPushWorker();
  }

  /**
   * 与拥有该threaddb 的对等节点交换threaddb 记录
   * @param tid threaddb ID
   */
  async exchange(tid: ThreadID): Promise<void> {
    try {
      // 获取threaddb 信息
      const info = await this.logstore.getThread(tid);
      await this.restorePendingPushes(tid, info.logs);

      // 收集所有日志的地址
      const addrs: TMultiaddr[] = [];
      for (const lg of info.logs) {
        addrs.push(...lg.addrs);
      }

      // 获取唯一对等点
      let peers = await this.uniquePeers(addrs);

      // 尝试从外部对象获取对等点
      const extPeers = await this.getPeers(tid);
      if (extPeers && extPeers.length > 0) {
        peers = extPeers;
      }

      // Explicit sync requires a reply for this thread from at least one replica.
      // Use the same configured peer set as pullThreadDeal.
      let failure: unknown = new Error("No peers available for database synchronization");
      for (const pid of peers) {
        try {
          await this.exchangeWithPeer(pid, tid);
          return;
        } catch (error) {
          failure = error;
        }
      }
      throw failure;
    } catch (err) {
      throw new Error(
        `Exchange failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 与单个对等点交换threaddb 边缘
   * @param pid 对等点ID
   * @param tid threaddb ID
   */
  private async exchangeWithPeer(pid: PeerId, tid: ThreadID): Promise<void> {
    const [client, error] = await this.getClient(pid);
    if (error || !client) throw error || new Error("ThreadDB peer unavailable");
    const dbClient = new DBClient(client, this.dc, this, this.logstore);
    await dbClient.exchangeEdges([tid]);
  }

  /**
   * 获取受保护的threaddb 连接器
   */
  getConnectorProtected(
    id: ThreadID,
    token?: Token,
  ): [Connector | undefined, boolean] {
    const [conn, exists] = this.getConnector(id);

    if (!exists) {
      return [undefined, true]; // threaddb 未被连接器使用
    }

    if (!token || !conn?.token || !this.bytesEqual(token, conn.token)) {
      return [undefined, false]; // 无效令牌
    }

    return [conn, true];
  }

  /**
   * 检查两个字节数组是否相等
   */
  bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;

    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }

    return true;
  }
}

/**
 * 记录收集器，用于合并多个对等点的记录
 * 线程安全版本
 */
class RecordCollector {
  private records: Map<string, Map<string, any>> = new Map();
  private counters: Map<string, number> = new Map();
  private mutex: AsyncMutex = new AsyncMutex();

  async updateHeadCounter(logId: string, counter: number): Promise<void> {
    await this.mutex.acquire();
    try {
      const current = this.counters.get(logId) || 0;
      if (counter > current) {
        this.counters.set(logId, counter);
      }
    } finally {
      this.mutex.release();
    }
  }

  async store(logId: string, record: any): Promise<void> {
    await this.mutex.acquire();
    try {
      let logRecords = this.records.get(logId);
      if (!logRecords) {
        logRecords = new Map();
        this.records.set(logId, logRecords);
      }
      // 使用记录的CID作为键，避免重复
      const key = record.cid().toString();
      logRecords.set(key, record);
    } finally {
      this.mutex.release();
    }
  }

  async batchUpdate(logId: string, rs: PeerRecords): Promise<void> {
    await this.mutex.acquire();
    try {
      // 更新计数器
      const current = this.counters.get(logId) || 0;
      if (rs.counter > current) {
        this.counters.set(logId, rs.counter);
      }

      // 存储记录
      let logRecords = this.records.get(logId);
      if (!logRecords) {
        logRecords = new Map();
        this.records.set(logId, logRecords);
      }

      // 避免forEach导致大循环卡顿，使用普通for循环并分片让出
      const records = rs.records;
      let lastYieldTime = Date.now();
      const TIME_SLICE = 12; // 12ms

      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        // cid() 计算可能会有些耗时
        const key = record.cid().toString();
        logRecords!.set(key, record);

        // 每处理 10 条记录或者时间片耗尽让出一次主线程
        if (
          (i > 0 && i % 10 === 0) ||
          Date.now() - lastYieldTime > TIME_SLICE
        ) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          lastYieldTime = Date.now();
        }
      }
    } finally {
      this.mutex.release();
    }
  }

  list(): Record<string, PeerRecords> {
    const result: Record<string, PeerRecords> = {};

    this.records.forEach((logRecords, logId) => {
      const records = Array.from(logRecords.values());
      result[logId] = {
        records,
        counter: this.counters.get(logId) || 0,
      };
    });

    return result;
  }
}
