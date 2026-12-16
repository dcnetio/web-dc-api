import { ThreadID } from "@textile/threads-id";
import { dcnet as dcnet_proto } from "../../../proto/dcnet_proto";
import { net as net_pb } from "../pb/net_pb";
import { Libp2pGrpcClient } from "grpc-libp2p-client";
import { IThreadLogInfo } from "../core/core";
import { Multiaddr, multiaddr, registry } from "@multiformats/multiaddr";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";
import { Key as ThreadKey } from "../common/key";
import { Ed25519PubKey, Ed25519PrivKey } from "../../../common/dc-key/ed25519";
import type { PublicKey, PrivateKey } from "@libp2p/interface";
import {
  extractPublicKeyFromPeerId,
  extractPeerIdFromMultiaddr,
} from "../../../common/dc-key/keyManager";
import { NewThreadOptions } from "../core/options";
import { ThreadInfo } from "../core/core";
import { CID } from "multiformats/cid";
import { PeerRecords, Protocol } from "./define";
import { logToProto, RecordFromProto } from "../cbor/record";
import { IRecord } from "../core/record";
import { PeerId } from "@libp2p/interface";
import { RecordToProto } from "../cbor/record";
import { Net } from "../core/app";
import { dcnet } from "../../../proto/dcnet_proto";
import { ThreadMuliaddr } from "../core/core";
import * as varint from "uint8-varint";
import { SymmetricKey } from "../common/key";
import {
  PeerIDConverter,
  CidConverter,
  MultiaddrConverter,
  ThreadIDConverter,
} from "../pb/proto-custom-types";
import { ILogstore } from "../core/logstore";
import { Client } from "@/common/dcapi";

export const GrpcStatus = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
};

interface Protocol {
  code: number;
  size: number;
  name: string;
  resolvable?: boolean | undefined;
  path?: boolean | undefined;
}

export class DBGrpcClient {
  client: Client;
  peerAddr: Multiaddr;
  net: Net;

  constructor(client: Client, net: Net, peerAddr?: Multiaddr) {
    this.client = client;
    this.net = net;
    this.peerAddr = peerAddr ?? this.client.peerAddr;
  }

  async requestThreadID(): Promise<string> {
    try {
      const message = new dcnet_proto.pb.ThreadIDRequest({});
      const messageBytes =
        dcnet_proto.pb.ThreadIDRequest.encode(message).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );

      const responseData = await grpcClient.unaryCall(
        "/dcnet.pb.Service/RequestThreadID",
        messageBytes,
        30000,
      );
      const decoded = dcnet_proto.pb.ThreadIDReply.decode(responseData);
      return uint8ArrayToString(decoded.threadID);
    } catch (err) {
      console.warn("RequestThreadID error:", err);
      throw err;
    }
  }

  async createThread(tid: string, opts: NewThreadOptions): Promise<ThreadInfo> {
    try {
      if (this.client.p2pNode == null) {
        throw new Error("p2pNode is null");
      }
      if (opts.threadKey == null) {
        throw new Error("threadKey is null");
      }
      const serverPeerId = await extractPeerIdFromMultiaddr(this.peerAddr);
      const sPubkey = await extractPublicKeyFromPeerId(serverPeerId);

      const message = new dcnet_proto.pb.CreateThreadRequest({});
      message.threadID = new TextEncoder().encode(tid);
      message.keys = await this.getThreadKeys(sPubkey, {
        threadKey: opts.threadKey,
        logKey: opts.logKey,
      });
      message.blockheight = opts.blockHeight;
      message.signature = opts.signature;
      const messageBytes =
        dcnet_proto.pb.CreateThreadRequest.encode(message).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );

      const responseData = await grpcClient.unaryCall(
        "/dcnet.pb.Service/CreateThread",
        messageBytes,
        30000,
      );
      const reply = dcnet_proto.pb.ThreadInfoReply.decode(responseData);
      const threadInfo = await this.threadInfoFromProto(reply);
      return threadInfo;
    } catch (err) {
      console.warn("CreateThread error:", err);
      throw err;
    }
  }

  async addLogToThread(
    tid: string,
    lid: string,
    opts: NewThreadOptions,
  ): Promise<void> {
    try {
      if (this.client.p2pNode == null) {
        throw new Error("p2pNode is null");
      }
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );

      const serverPeerId = grpcClient.node.peerId;
      const sPubkey = await extractPublicKeyFromPeerId(serverPeerId);
      const message = new dcnet_proto.pb.AddLogToThreadRequest({});
      message.threadID = new TextEncoder().encode(tid);
      message.logID = new TextEncoder().encode(lid);
      message.peerid = new TextEncoder().encode(serverPeerId.toString());
      message.blockheight = opts.blockHeight;
      message.signature = opts.signature;
      const messageBytes =
        dcnet_proto.pb.AddLogToThreadRequest.encode(message).finish();
      await grpcClient.unaryCall(
        "/dcnet.pb.Service/AddLogToThread",
        messageBytes,
        30000,
      );
    } catch (err: any) {
      if (err.message.includes("log has binded to thread")) {
        return;
      }
      throw err;
    }
  }

  async threadInfoFromProto(
    reply: dcnet_proto.pb.IThreadInfoReply,
  ): Promise<ThreadInfo> {
    if (!reply.threadID) {
      throw new Error("Missing required field: threadID");
    }

    const threadID = ThreadID.fromString(
      new TextDecoder().decode(reply.threadID),
    );
    const logs: IThreadLogInfo[] = reply.logs
      ? await Promise.all(
          reply.logs.map(async (lg) => {
            if (!lg.ID || !lg.pubKey) {
              throw new Error(
                "Missing required fields in LogInfo: id or pubKey",
              );
            }
            const id = PeerIDConverter.fromBytes(lg.ID);
            //  //logid 解析更新
            //    const multihash = decode(lg.ID);
            //   const id = peerIdFromMultihash(multihash);
            const pubKey = Ed25519PubKey.publicKeyFromProto(lg.pubKey);
            let privKey: Ed25519PrivKey | undefined = undefined;
            if (lg.privKey?.length == 64) {
              privKey = Ed25519PrivKey.privateKeyFromProto(lg.privKey);
            }
            const addrs =
              lg.addrs?.map((addr) => MultiaddrConverter.fromBytes(addr)) || [];

            const head = lg.head ? CidConverter.fromBytes(lg.head) : null;

            let counter = -1;
            if (lg.counter && lg.counter.length > 0) {
              const view = new DataView(
                lg.counter.buffer,
                lg.counter.byteOffset,
                lg.counter.byteLength,
              );
              counter = Number(view.getBigUint64(0, false)); // false = big-endian
            }
            return {
              id,
              pubKey,
              ...(privKey ? { privKey } : {}),
              addrs,
              managed: true,
              head: {
                id: head || CID.parse(""),
                counter,
              },
            };
          }),
        )
      : [];

    const addrs: ThreadMuliaddr[] = [];
    if (reply.addrs && reply.addrs.length > 0) {
      for (const addrBytes of reply.addrs) {
        try {
          //addrBytes 移除code为406,长度为-1的数据
          // 处理含有 /thread 协议的多地址
          // thread 协议码为 406
          let processedBytes = this.removeThreadProtocol(addrBytes);
          // 使用处理后的字节创建多地址
          let addr = multiaddr(processedBytes);
          const threadMultiaddr = new ThreadMuliaddr(addr, threadID);
          addrs.push(threadMultiaddr);
        } catch (addrErr: any) {
          console.warn(`Skipping invalid multiaddr: ${addrErr.message}`);
          // Continue with other addresses
        }
      }
    }
    const threadInfo = new ThreadInfo(threadID, logs, addrs);
    return threadInfo;
  }

  removeThreadProtocol(bytes: Uint8Array): Uint8Array {
    let i = 0;
    while (i < bytes.length) {
      const code = varint.decode(bytes, i);
      if (code == Protocol.code) {
        // 406,截取前面的数据
        return bytes.slice(0, i);
      }
      const n = varint.encodingLength(code);
      const p = protocols(code);
      const size = this.sizeForAddr(p, bytes.slice(i + n));

      if (size === 0) {
        i += n;
        continue;
      }
      const addr = bytes.slice(i + n, i + n + size);
      i += size + n;

      if (i > bytes.length) {
        throw new Error("invalid multiaddr");
      }
      if (p.path === true) {
        break;
      }
    }
    return bytes;
  }

  sizeForAddr(p: Protocol, addr: Uint8Array | number[]): number {
    if (p.size > 0) {
      return p.size / 8;
    } else if (p.size === 0) {
      return 0;
    } else {
      const size = varint.decode(
        addr instanceof Uint8Array ? addr : Uint8Array.from(addr),
      );
      return size + varint.encodingLength(size);
    }
  }

  async getThreadKeys(
    sPubkey: Ed25519PubKey,
    args: { threadKey: ThreadKey; logKey?: PrivateKey | PublicKey | undefined },
  ): Promise<dcnet_proto.pb.Keys> {
    try {
      const threadKeyEncrypt = await sPubkey.encrypt(args.threadKey.toBytes());
      let logKeyEncrpt: Uint8Array;
      if (args.logKey) {
        if (args.logKey instanceof Ed25519PrivKey) {
          logKeyEncrpt = await sPubkey.encrypt(
            Ed25519PubKey.publicKeyToProto(args.logKey.publicKey),
          );
        } else if (args.logKey instanceof Ed25519PubKey) {
          logKeyEncrpt = await sPubkey.encrypt(
            Ed25519PubKey.publicKeyToProto(args.logKey),
          );
        } else {
          logKeyEncrpt = await sPubkey.encrypt(args.logKey.raw);
        }
      } else {
        logKeyEncrpt = await sPubkey.encrypt(new Uint8Array(0));
      }
      const keys = new dcnet_proto.pb.Keys({
        threadKeyEncrpt: threadKeyEncrypt,
        logKeyEncrpt: logKeyEncrpt,
      });
      return keys;
    } catch (err) {
      console.warn("getThreadKeys error:", err);
      throw err;
    }
  }

  /**
   * 从特定对等点获取记录
   * 注意: 这是一个假设的实现，需要根据你的实际gRPC客户端实现来调整
   */
  async getRecordsFromPeer(
    req: any,
    serviceKey: SymmetricKey,
  ): Promise<Record<string, PeerRecords>> {
    try {
      // 编码请求消息
      const messageBytes = net_pb.pb.GetRecordsRequest.encode(req).finish();

      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );
      // 调用 gRPC 方法
      // An old node database may have committed a partial index batch.
      // Retry that exact page only, sharing the original RPC time budget.
      const deadline = Date.now() + 120000;
      let responseData: Uint8Array;
      for (let attempt = 0; ; attempt++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("GetRecords timed out");
        try {
          responseData = await grpcClient.unaryCall(
            "/net.pb.Service/GetRecords", messageBytes, remaining,
          );
          break;
        } catch (err: any) {
          const message = String(err?.message ?? err);
          if (err?.name === "AggregateError" || message.includes("All promises were rejected")) {
            throw new Error("UNAVAILABLE: All connection attempts failed");
          }
          const delay = 50 * 2 ** attempt;
          if (attempt >= 3 || !message.endsWith("committed index scan paused; retry this page") ||
              Date.now() + delay >= deadline) throw err;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }

      // 解码响应
      const response = net_pb.pb.GetRecordsReply.decode(responseData);

      // 处理响应数据
      const result: Record<string, PeerRecords> = {};
      const logs = response.logs || [];
      const isIOS =
        typeof navigator !== "undefined" &&
        /iPhone|iPad|iPod/i.test(navigator.userAgent);

      // 外层循环：遍历每个日志，每处理一个日志后让出控制权
      for (let logIndex = 0; logIndex < logs.length; logIndex++) {
        const logInfo = logs[logIndex];
        if (!logInfo.logID) continue;

        const logId = PeerIDConverter.fromBytes(logInfo.logID).toString();
        const rawRecords = logInfo.records || [];

        // 预分配数组大小
        const unsortedRecords: IRecord[] = new Array(rawRecords.length);

        // 内层循环：处理记录，使用更小的批量
        const BATCH_SIZE = isIOS ? 20 : 50;

        for (let i = 0; i < rawRecords.length; i += BATCH_SIZE) {
          const end = Math.min(i + BATCH_SIZE, rawRecords.length);
          const promises = [];

          for (let j = i; j < end; j++) {
            promises.push(
              RecordFromProto(
                rawRecords[j] as net_pb.pb.Log.Record,
                serviceKey,
              ).then((record) => {
                unsortedRecords[j] = record;
              }),
            );
          }

          await Promise.all(promises);

          // 每处理一批就让出主线程，保持UI响应
          await new Promise((resolve) => setTimeout(resolve, 0));
        }

        // 根据链表结构排序记录
        const sortedRecords = await this.sortRecordsChain(unsortedRecords);

        result[logId] = {
          records: sortedRecords,
          counter: Number(logInfo.log?.counter?.toString() || 0),
        };

        // 每处理完一个日志，让出控制权
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      return result;
    } catch (err) {
      throw err;
    }
  }

  /**
   * 根据链表结构排序记录
   * 确保第二个记录的 prevID() 等于第一个记录的 cid()，以此类推
   */
  private async sortRecordsChain(records: IRecord[]): Promise<IRecord[]> {
    if (records.length <= 1) {
      return records;
    }

    const sorted: IRecord[] = [];
    const recordMap = new Map<string, IRecord>();
    const prevToRecordMap = new Map<string, IRecord>(); // 建立 prevID -> record 的反向索引
    let headRecord: IRecord | null = null;

    // 建立双向映射：blockID -> record 和 prevID -> record
    for (const record of records) {
      const blockId = record.cid().toString();
      recordMap.set(blockId, record);

      const prevId = record.prevID();
      if (prevId) {
        prevToRecordMap.set(prevId.toString(), record);
      }
    }

    // 找到链表头部（没有前驱的记录）
    for (const record of records) {
      const prevId = record.prevID();
      if (!prevId || !recordMap.has(prevId.toString())) {
        // 这是头部记录（没有前驱或前驱不在当前记录集合中）
        headRecord = record;
        break;
      }
    }

    if (!headRecord) {
      // 如果找不到明确的头部，尝试找到最早的记录
      console.warn("No clear head record found, using first record as head");
      headRecord = records[0] ? records[0] : null;
    }

    // 从头部开始构建有序链表，使用反向索引加速查找
    let currentRecord = headRecord;
    const processed = new Set<string>();
    let processedCount = 0;

    while (
      currentRecord &&
      !processed.has(currentRecord.cid().toString())
    ) {
      sorted.push(currentRecord);
      const currentBlockId = currentRecord.cid().toString();
      processed.add(currentBlockId);
      processedCount++;

      // 每处理500条记录让出主线程（降低频率以提高性能）
      if (processedCount % 500 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      // 使用反向索引快速查找下一个记录（O(1) 而不是 O(n)）
      const nextRecord = prevToRecordMap.get(currentBlockId);

      // 如果找到了下一个记录且未处理过，继续
      if (nextRecord && !processed.has(nextRecord.cid().toString())) {
        currentRecord = nextRecord;
      } else {
        currentRecord = null;
      }
    }

    if (sorted.length !== records.length) {
      throw new Error("Peer returned a disconnected database record chain");
    }

    return sorted;
  }

  async pushRecordToPeer(
    tid: ThreadID,
    lid: PeerId,
    rec: IRecord,
    counter: number,
    logstore: ILogstore,
  ): Promise<void> {
    const body = new net_pb.pb.PushRecordRequest.Body();
    body.threadID = ThreadIDConverter.toBytes(tid.toString());
    body.logID = PeerIDConverter.toBytes(lid.toString());
    body.record = await RecordToProto(this.net.bstore, rec);
    const message = new net_pb.pb.PushRecordRequest();
    message.body = body;
    message.counter = counter;
    // 编码请求
    const messageBytes = net_pb.pb.PushRecordRequest.encode(message).finish();
    const grpcClient = new Libp2pGrpcClient(
      this.client.p2pNode,
      this.peerAddr,
      this.client.token,
      this.client.protocol,
    );
    // 调用gRPC方法
    await grpcClient.unaryCall(
      "/net.pb.Service/PushRecord",
      messageBytes,
      30000, // 30秒超时
    );
  }

  async pushLogToPeer(
    tid: ThreadID,
    lid: PeerId,
    logstore: ILogstore,
  ): Promise<void> {
    try {
      // Reject this attempt so the worker can retry, even if getLog stalls.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Getting log information timed out")), 10000);
      });
      const log = await Promise.race([logstore.getLog(tid, lid), timeout])
        .finally(() => clearTimeout(timer));
      // 准备日志推送请求
      const logBody = new net_pb.pb.PushLogRequest.Body();
      logBody.threadID = ThreadIDConverter.toBytes(tid.toString());
      logBody.log = await logToProto(log);

      const logRequest = new net_pb.pb.PushLogRequest();
      logRequest.body = logBody;
      // 推送缺失的日志
      const logMessageBytes =
        net_pb.pb.PushLogRequest.encode(logRequest).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );
      await grpcClient.unaryCall(
        "/net.pb.Service/PushLog",
        logMessageBytes,
        30000,
      );
    } catch (logErr) {
      throw new Error(
        `Error pushing missing log: ${
          logErr instanceof Error ? logErr.message : String(logErr)
        }`,
      );
    }
  }

  async exchangeEdges(
    req: net_pb.pb.ExchangeEdgesRequest,
  ): Promise<net_pb.pb.ExchangeEdgesReply> {
    try {
      const messageBytes = net_pb.pb.ExchangeEdgesRequest.encode(req).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );
      // 调用 gRPC 方法
      const response = await grpcClient.unaryCall(
        "/net.pb.Service/ExchangeEdges",
        messageBytes,
        30000,
      );
      // 解码响应
      return net_pb.pb.ExchangeEdgesReply.decode(response);
    } catch (err) {
      throw err;
    }
  }

  /**
   * 获取threaddb 中的日志
   * @param tid threaddb ID
   * @returns 日志信息数组
   */
  async getLogs(
    tid: ThreadID,
    sk: Uint8Array,
  ): Promise<net_pb.pb.GetLogsReply> {
    try {
      const body = new net_pb.pb.GetLogsRequest.Body();
      body.threadID = tid.toBytes();
      body.serviceKey = sk;

      const req = new net_pb.pb.GetLogsRequest();
      req.body = body;
      // 编码请求
      const messageBytes = net_pb.pb.GetLogsRequest.encode(req).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );

      // 调用 gRPC 方法
      const response = await grpcClient.unaryCall(
        "/net.pb.Service/GetLogs",
        messageBytes,
        30000, // 设置超时时间为30秒
      );
      // 解码响应
      const reply = net_pb.pb.GetLogsReply.decode(response);
      return reply;
    } catch (err) {
      console.warn(
        `getLogs error for peer ${this.client.peerAddr.toString()}:`,
        err,
      );
      throw err;
    }
  }

  async getThreadFromPeer(tid: ThreadID): Promise<ThreadInfo> {
    try {
      const req = new dcnet.pb.GetThreadRequest();
      req.threadID = tid.toBytes();

      // 编码请求
      const messageBytes = dcnet.pb.GetThreadRequest.encode(req).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );

      // 调用 gRPC 方法
      const response = await grpcClient.unaryCall(
        "/dcnet.pb.Service/GetThread",
        messageBytes,
        30000, // 设置超时时间为30秒
      );
      // 解码响应
      const reply = dcnet.pb.ThreadInfoReply.decode(response);
      const threadInfo = await this.threadInfoFromProto(reply);
      return threadInfo;
    } catch (err) {
      console.warn(
        `getThreadFromPeer error for peer ${this.peerAddr.toString()}:`,
        err,
      );
      throw err;
    }
  }

  async addThreadSpace(
    tid: ThreadID,
    space: number,
    opts: NewThreadOptions,
  ): Promise<void> {
    try {
      const message = new dcnet_proto.pb.AddThreadSpaceRequest({});
      message.threadID = new TextEncoder().encode(tid.toString());
      message.blockheight = opts.blockHeight;
      message.space = space;
      message.signature = opts.signature;
      if (opts.vaccount) {
        message.vaccount = opts.vaccount.bytes();
      }

      const messageBytes =
        dcnet_proto.pb.AddThreadSpaceRequest.encode(message).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );

      await grpcClient.unaryCall(
        "/dcnet.pb.Service/AddThreadSpace",
        messageBytes,
        30000,
      );
    } catch (err) {
      console.warn("AddThreadSpace error:", err);
      throw err;
    }
  }

  async getThreadUsedSpace(tid: ThreadID): Promise<number> {
    try {
      // Generate random number for request
      const randnum = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);

      const message = new dcnet_proto.pb.GetThreadUsedSpaceRequest({});
      message.threadID = new TextEncoder().encode(tid.toString());
      message.randnum = randnum;

      const messageBytes =
        dcnet_proto.pb.GetThreadUsedSpaceRequest.encode(message).finish();
      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.peerAddr,
        this.client.token,
        this.client.protocol,
      );

      const response = await grpcClient.unaryCall(
        "/dcnet.pb.Service/GetThreadUsedSpace",
        messageBytes,
        30000,
      );

      const reply = dcnet_proto.pb.GetThreadUsedSpaceReply.decode(response);

      // Return used size as number
      // Note: proto uint64 is decoded as number or Long, need to convert to number
      const usedSize =
        typeof reply.usedsize === "number"
          ? reply.usedsize
          : Number(reply.usedsize);

      return usedSize;
    } catch (err) {
      console.warn("GetThreadUsedSpace error:", err);
      throw err;
    }
  }
}
function protocols(proto: number | string): Protocol {
  const codec = registry.getProtocol(proto);

  return {
    code: codec.code,
    size: codec.size ?? 0,
    name: codec.name,
    // @ts-ignore
    resolvable: Boolean((codec as any).resolvable),
    path: Boolean((codec as any).path),
  };
}
