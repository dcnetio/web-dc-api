import { Libp2pGrpcClient } from "grpc-libp2p-client";
import type { Client } from "../../common/dcapi";
import { dcnet } from "../../proto/dcnet_proto";
import { Helia } from "helia";
import { Libp2p } from "libp2p";
import { DCContext } from "../../../lib/interfaces/DCContext";
import { uint32ToLittleEndianBytes, uint64ToLittleEndianBytes } from "../../util/utils";
import { UploadStatus } from "../../common/types/types";

const uploadRespondStatus = {
  FilePulling: 3, //文件拉取中
  PullFail: 4, //拉取失败
  PullSuccess: 5, //拉取成功
  BlockFinality: 6, //区块已经最终
  FinalityTimeout: 7, //最终化超时
  FaultSize: 8, //文件大小错误
  FaultCount: 9, //文件总数错误
  NoUserSpace: 10, //用户存储空间不足
  NoPeerSpace: 11, //节点空间不足
  SpaceExpire: 12, //用户空间过期
  Error: 13, //内部错误
  TooManyBackups: 14, //备份过多
  QuotaUnsupported: 16,
  VAccountParseError: 15, //Virth Account解析错误
};

// Only FilePulling is a progress event. Unknown replies must never keep
// the caller waiting for another frame after the server has closed.
function uploadReply(code: number): [UploadStatus, Error?] {
  switch (code) {
    case uploadRespondStatus.FilePulling: return [UploadStatus.UPLOADING];
    case uploadRespondStatus.PullSuccess:
    case uploadRespondStatus.BlockFinality: return [UploadStatus.OK];
    case uploadRespondStatus.PullFail: return [UploadStatus.PULLERROR, new Error("节点拉取文件失败")];
    case uploadRespondStatus.FinalityTimeout: return [UploadStatus.ABNORMAL, new Error("文件上链确认超时")];
    case uploadRespondStatus.FaultSize: return [UploadStatus.FILESIZEERROR, new Error("文件大小校验失败")];
    case uploadRespondStatus.FaultCount: return [UploadStatus.FILECOUNTERROR, new Error("文件数量校验失败")];
    case uploadRespondStatus.NoUserSpace: return [UploadStatus.NOSPACE, new Error("用户存储空间不足")];
    case uploadRespondStatus.NoPeerSpace: return [UploadStatus.ERROR, new Error("节点存储空间不足")];
    case uploadRespondStatus.SpaceExpire: return [UploadStatus.ERROR, new Error("用户存储空间已过期")];
    case uploadRespondStatus.TooManyBackups: return [UploadStatus.ERROR, new Error("文件备份数量已达上限")];
    case uploadRespondStatus.VAccountParseError: return [UploadStatus.ERROR, new Error("虚拟账户解析失败")];
    case uploadRespondStatus.QuotaUnsupported:
      return [UploadStatus.ERROR, new Error("存储协调节点不支持空间预占，请联系管理员升级节点")];
    default: return [UploadStatus.ERROR, new Error(`存储节点返回错误（状态码 ${code}）`)];
  }
}

export class FileClient {
  client: Client;
  dcNodeClient: Helia<Libp2p>;
  context: DCContext;

  constructor(
    dcClient: Client,
    dcNodeClient: Helia<Libp2p>,
    context: DCContext
  ) {
    this.client = dcClient;
    this.dcNodeClient = dcNodeClient;
    this.context = context;
  }

  async storeFile(
    fileSize: number,
    blockHeight: number,
    cid: string,
    peerId: string,
    onUpdateTransmitSize: (status: UploadStatus, size: number, error?: Error) => void,
    signal?: AbortSignal
  ): Promise<void> {

    const sizeValue = uint64ToLittleEndianBytes(fileSize);
    const bhValue = uint32ToLittleEndianBytes(blockHeight ? blockHeight : 0);
    const typeValue = uint32ToLittleEndianBytes(1);
    // 将字符串 (dc.ConnectedDc.peerid) 转换为字节数组
    const peerIdValue = new TextEncoder().encode(peerId);
    const cidIdValue = new TextEncoder().encode(cid);
    // 组合所有部分
    const messageParts = new Uint8Array([
      ...cidIdValue,
      ...sizeValue,
      ...bhValue,
      ...typeValue,
      ...peerIdValue,
    ]);
    const signature = await this.context.sign(messageParts);
    if (this.client.p2pNode == null) {
      throw new Error("p2pNode is null");
    }
    const message = new dcnet.pb.StroeFileRequest({});
    message.cid = new TextEncoder().encode(cid);
    message.filesize = fileSize;
    message.blockheight = blockHeight;
    message.signature = signature;
    const messageBytes = dcnet.pb.StroeFileRequest.encode(message).finish();

    let terminal = false;
    const onDataCallback = (payload: Uint8Array) => {
      if (terminal) return;
      const reply = dcnet.pb.StroeFileReply.decode(payload);
      const [status, error] = uploadReply(reply.status);
      terminal = status !== UploadStatus.UPLOADING;
      onUpdateTransmitSize(status, Number(reply.receivesize), error);
    };

    const grpcClient = new Libp2pGrpcClient(
      this.client.p2pNode,
      this.client.peerAddr,
      this.client.token,
      this.client.protocol
    );

    await grpcClient.Call(
      "/dcnet.pb.Service/StoreFile",
      messageBytes,
      100000,
      "server-streaming",
      onDataCallback,
      undefined,
      undefined,
      (cause) => {
        if (terminal) return;
        terminal = true;
        const error = cause instanceof Error ? cause : new Error(String(cause));
        onUpdateTransmitSize(UploadStatus.ERROR, 0, error);
      },
      // 上传被放弃时靠这个信号把流收掉，否则它会一直占着槽位直到 100s 超时
      { signal }
    );
    if (!terminal) throw new Error("文件上传流提前结束，未收到节点确认");
  }

  /**
   * Stores a folder on the DC network
   * @param id - CID of the folder to store
   * @param options - File options including signature, size, etc.
   * @returns AsyncIterable that yields storage status updates
   */
  async storeFolder(
    cid: string,
    options: {
      signature: Uint8Array;
      blockHeight: number;
      fileSize: number;
      fileCount: number;
      pubkey: Uint8Array;
      vaccount?: any;
    },
    updateTransmitCount: (status: UploadStatus, total: number, progress: number) => void,
    onErrorCallback?: (error: Error, status?: UploadStatus) => void
  ): Promise<void> {
    try {
      // Check client
      if (this.client.p2pNode == null) {
        throw new Error("p2pNode is null");
      }

      // Create the request message
      const message = new dcnet.pb.StoreFolderRequest({
        cid: new TextEncoder().encode(cid),
        filecount: options.fileCount,
        foldersize: options.fileSize,
        blockheight: options.blockHeight,
        signature: options.signature
      });

      // Add virtual account if provided
      if (options.vaccount) {
        try {
          message.vaccount = options.vaccount.pubKeyRaw;
        } catch (error: any) {
          throw new Error("Failed to parse virtual account: " + error.message);
        }
      }

      // Encode the message
      const messageBytes = dcnet.pb.StoreFolderRequest.encode(message).finish();
      let terminal = false;
      const onDataCallback = (payload: Uint8Array) => {
        if (terminal) return;
        const reply = dcnet.pb.StoreFolderReply.decode(payload);
        const [status, error] = uploadReply(reply.status);
        terminal = status !== UploadStatus.UPLOADING;
        if (error) onErrorCallback?.(error, status);
        updateTransmitCount?.(status, options.fileCount, reply.receivecount);
      };

      const grpcClient = new Libp2pGrpcClient(
        this.client.p2pNode,
        this.client.peerAddr,
        this.client.token,
        this.client.protocol
      );

      await grpcClient.Call(
        "/dcnet.pb.Service/StoreFolder",
        messageBytes,
        100000,
        "server-streaming",
        onDataCallback,
      );
      if (!terminal) throw new Error("目录上传流提前结束，未收到节点确认");
    } catch (err) {
      onErrorCallback?.(err instanceof Error ? err : new Error(String(err)));
    }
  }
}
