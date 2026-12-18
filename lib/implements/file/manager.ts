import { UploadStatus, type DCConnectInfo } from "../../common/types/types";
import { readBuilderBlock, MissingBuilderBlock, verifyBuilderBlock } from "./builder-block";
import { FileClient } from "./client";
import type { Helia } from "helia";
import { ChainUtil } from "../../common/chain";
import { Errors as GErrors } from "../../common/error";

import {
  compareByteArrays,
  concatenateUint8Arrays,
  mergeUInt8Arrays,
  sleep,
  uint32ToLittleEndianBytes,
  uint64ToBigEndianBytes,
  uint64ToLittleEndianBytes,
  iterableToUint8Array,
  getPeerIdString,
} from "../../util/utils";

import {
  unixfs,
  type ExtendedStatOptions,
  type ExtendedFileStats,
  type ExtendedDirectoryStats,
  type ExtendedRawStats,
} from "@helia/unixfs";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import { SymmetricKey } from "../threaddb/common/key";
import { CID } from "multiformats/cid";
import { BrowserType, DcUtil } from "../../common/dcutil";
import { decryptContent } from "../../util/dccrypt";
import { Uint8ArrayList } from "uint8arraylist";
import { Libp2p, Stream } from "@libp2p/interface";
import { cidNeedConnect } from "../../common/constants";
import { SeekableFileStream } from "./seekableFileStream";
import { AccountClient } from "../account/client";
import { DCContext } from "../../../lib/interfaces/DCContext";
import { multiaddr, Multiaddr } from "@multiformats/multiaddr";
import * as dagPb from "@ipld/dag-pb";
import { createAbortController } from "../../common/abort";
import type { PeerFileOptions } from "../../interfaces/file-interface";

const NonceBytes = 12;
const TagBytes = 16;
const dcFileHead = "$$dcfile$$";
const chunkSize = 3 * 1024 * 1024; // 3MB chunks

// Match dcnode/core/filedag and historical Helia file CIDs.
// The 3 MiB encryption frame above is independent of UnixFS block boundaries.
function dcImportOptions() {
  return {
    cidVersion: 1 as const,
    rawLeaves: false,
    leafType: "file" as const,
    chunker: fixedSize({ chunkSize: 1 << 20 }),
    layout: balanced({ maxChildrenPerNode: 1024 }),
  };
}

// DAG 预取参数，见 prefetchFileDag 的说明。
const dagBlockConcurrency = 3;
// 首次尝试快速探测根块。单块文件的根本身可能有 1 MiB，超时后按完整块重试。
const dagRootTimeoutMs = 5000;
const dagRootAttempts = 4;
// Bitswap 没有块内断点续传，完整块需要更长的单次超时。
const dagChildTimeoutMs = 25000;
const dagChildAttempts = 3;
// 重试之间要等一下：块 broker 全失败时（LoadBlockFailedError）是立刻返回的，
// 不退避的话几次重试会在同一毫秒内烧完，等于没重试。
const dagRetryBackoffMs = 600;
// 指定构建节点的预览可能要在弱网上下载整块。空闲窗口要能容纳最后
// 一个子块的全部重试和退避，避免快要完成时被外层提前取消。
const peerRootTimeoutMs = 15_000;
const peerChildTimeoutMs = 35_000;
const peerIdleTimeoutMs = peerChildTimeoutMs * dagChildAttempts +
  dagRetryBackoffMs * dagChildAttempts * (dagChildAttempts - 1) / 2 + 3_000;
// 创建一个可以取消的信号
const controller = createAbortController();
const { signal } = controller;

// 错误定义
export class FileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileError";
  }
}
export const Errors = {
  ErrNoDcPeerConnected: new FileError("no dc peer connected"),
  ErrNoFileChose: new FileError("no file choose"),
  ErrNoPeerIdIsNull: new FileError("peerId is null"),
  ErrNoNeedUpload: new FileError("no need upload"),
  ErrPublicKeyIsNull: new FileError("publickey is null"),
  ErrBuildServerConnect: new FileError("build server connect error"),
  ErrCidIsNull: new FileError("cid is null"),
  ErrDcNodeNotInitialized: new FileError("dcNodeClient is not initialized"),
  ErrUploadAborted: new FileError("upload aborted"),
};

/** 调用方已放弃这次上传时抛出，用来把各层的 await 一路解开 */
// Some transports settle after the deadline. Leave the late operation
// attached to its aborted signal so it cannot cache data or report progress.
function waitForBlock<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new FileError("fetch dag aborted"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new FileError("fetch dag aborted"));
    signal.addEventListener("abort", abort, { once: true });
    start().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw Errors.ErrUploadAborted;
  }
}

export interface MediaController {
  restart(): {
    videoElement: HTMLVideoElement;
    mediaUrl: string;
    controller: MediaController;
  };
  dispose(): void;
}
interface CustomMessage {
  type: number; // uint8 (1字节)
  version: number; // uint16 (2字节, 大端序)
  payload: Uint8Array; // 二进制数据
}

export class FileManager {
  dc: DcUtil;
  connectedDc: DCConnectInfo = {};
  chainUtil: ChainUtil;
  dcNodeClient: Helia<Libp2p>;
  context: DCContext;
  constructor(
    dc: DcUtil,
    connectedDc: DCConnectInfo,
    chainUtil: ChainUtil,
    dcNodeClient: Helia<Libp2p>,
    context: DCContext,
  ) {
    this.dc = dc;
    this.connectedDc = connectedDc;
    this.chainUtil = chainUtil;
    this.dcNodeClient = dcNodeClient;
    this.context = context;
  }

  private async createTransferStreamWithRetry(
    nodeAddr: Multiaddr,
    type: number,
    oid: string,
    maxRetries: number = 1,
    signal?: AbortSignal,
  ): Promise<void> {
    let attempt = 0;
    let lastError: unknown = null;

    while (attempt <= maxRetries) {
      throwIfAborted(signal);
      try {
        await this.dc.createTransferStream(
          this.dcNodeClient.libp2p,
          this.dcNodeClient.blockstore,
          nodeAddr,
          type,
          oid,
          { signal },
        );
        return;
      } catch (error) {
        lastError = error;
        attempt += 1;
        if (attempt > maxRetries) {
          break;
        }

        try {
          await this.dc.connectToPeerWithAddr(nodeAddr.toString(), { signal });
        } catch (reconnectError) {
          if (signal?.aborted) {
            throwIfAborted(signal);
          }
          console.warn("createTransferStream reconnect failed:", reconnectError);
        }
      }
    }

    if (lastError) {
      throw lastError;
    }
  }
  // 处理文件头
  async _processHeader(
    pubkeyBytes: Uint8Array,
    fileSize: number,
    content: Uint8Array,
    isFirstChunk: boolean,
  ): Promise<Uint8Array> {
    if (isFirstChunk) {
      // 计算 pubkey 的 hash
      const pubkeyHash = await crypto.subtle.digest(
        "SHA-256",
        pubkeyBytes as any,
      );
      const pubkeyHashArray = new Uint8Array(pubkeyHash);

      // 创建文件头
      const headArray = new TextEncoder().encode(dcFileHead);
      const pubkeyHashPart = pubkeyHashArray.slice(10, 24);

      // 创建表示文件大小的字节数组
      const realSizeBuffer = uint64ToBigEndianBytes(fileSize);
      const realSizeBytes = new Uint8Array(realSizeBuffer);

      // 组合所有部分
      const result = new Uint8Array([
        ...headArray,
        ...pubkeyHashPart,
        ...realSizeBytes,
        ...content,
      ]);

      return result;
    }
    return content;
  }
  async _uploadLargeFileAdvanced(
    file: File,
    resumeState = { offset: 0, chunkHashes: [] },
    pubkeyBytes?: Uint8Array,
    symKey?: SymmetricKey | null,
    signal?: AbortSignal,
  ): Promise<CID | null> {
    const fs = unixfs(this.dcNodeClient);

    let offset = resumeState.offset || 0;
    const chunkHashes = resumeState.chunkHashes || {};

    const _this = this;

    // 创建符合流式接口的内容生成器
    const contentStream = async function* () {
      // 空文件也要让节点能校验所有权。没有明文分段，不生成空的加密帧。
      if (file.size === 0 && pubkeyBytes && offset === 0) {
        throwIfAborted(signal);
        yield await _this._processHeader(pubkeyBytes, 0, new Uint8Array(), true);
        return;
      }
      while (offset < file.size) {
        // 检查取消信号：调用方已经放弃时不要再读下一块，也不要再往节点写
        throwIfAborted(signal);

        // 读取分块
        const chunk = file.slice(offset, offset + chunkSize);
        const arrayBuffer = await chunk.arrayBuffer();
        let content = new Uint8Array(arrayBuffer);

        // 加密处理
        if (symKey) {
          content = (await symKey.encrypt(content)) as any;
        }

        // 文件头处理（仅在第一个分块添加）
        if (pubkeyBytes && offset === 0) {
          content = (await _this._processHeader(
            pubkeyBytes,
            file.size,
            content,
            true, // isFirstChunk
          )) as any;
        }

        throwIfAborted(signal);
        offset += chunkSize;
        yield content;
      }
    };
    // dcnode 按根节点识别布局，重新导入完整字节流并校验 CID。
    // 这里的 UnixFS 分块独立于上面的 3 MiB 加密分段和目录分片阈值。
    const cid = await fs.addByteStream(contentStream(), {
      ...dcImportOptions(),
      signal,
    });
    throwIfAborted(signal);
    return cid;
  }

  /**
   * 检查当前连接的节点是否已经绑定到用户账户
   * @returns 如果已绑定则返回true，否则返回false
   */
  async isAccessPeerIdBinded(): Promise<boolean> {
    const userInfo = await this.chainUtil.refreshUserInfo(
      this.context.getPubkeyRaw(),
    );

    if (userInfo.requestPeers && userInfo.requestPeers.length > 0) {
      for (const peerId of userInfo.requestPeers) {
        // 已经是绑定节点，直接返回true
        if (peerId === getPeerIdString(this.connectedDc.nodeAddr)) {
          return true;
        }
      }
    }
    return false;
  }

  // 上传文件
  async addFile(
    file: File,
    enkey: string,
    onUpdateTransmitSize: (status: UploadStatus, size: number, error?: Error) => void,
    vaccount?: string,
    signal?: AbortSignal,
  ): Promise<[string | null, Error | null]> {
    if (signal?.aborted) {
      return [null, Errors.ErrUploadAborted];
    }
    if (!this.connectedDc?.client) {
      return [null, Errors.ErrNoDcPeerConnected];
    }
    if (!this.connectedDc || !this.connectedDc.nodeAddr) {
      console.warn("=========Errors.ErrNoDcPeerConnected");
      return [null, Errors.ErrNoDcPeerConnected];
    }

    // this.dcNodeClient.libp2p.dialProtocol(this.connectedDc.nodeAddr, '/ipfs/bitswap/1.2.0')
    const blockHeight = await this.chainUtil.getBlockHeight();
    const peerId = getPeerIdString(this.connectedDc.nodeAddr);
    if (!peerId) {
      return [null, Errors.ErrNoPeerIdIsNull];
    }
    let resCid = "";
    try {
      if (!(await this.isAccessPeerIdBinded())) {
        // 检查当前连接的节点是否已经绑定到用户账户,没绑定,执行绑定
        const accountClient = new AccountClient(this.connectedDc.client);
        await accountClient.bindAccessPeerToUser(
          this.context,
          blockHeight ? blockHeight : 0,
          peerId,
        );
        //等待绑定信息上链,最多等待20秒
        let waitCount = 0;
        while (true) {
          if (signal?.aborted) {
            return [null, Errors.ErrUploadAborted];
          }
          if (await this.isAccessPeerIdBinded()) {
            break;
          }
          waitCount += 1;
          if (waitCount > 30) {
            return [null, new FileError("No access auth to peer")]; // 使用正确的错误返回格式
          }
          await sleep(1000); // 使用毫秒，等同于1秒
        }
      }
    } catch (error: any) {
      return [null, error];
    }

    try {
      const fileSize = file.size;
      const symKey =
        enkey && enkey.length > 0 ? SymmetricKey.fromString(enkey) : null;
      const fs = unixfs(this.dcNodeClient);
      const pubkeyBytes = this.context.getPubkeyRaw();
      // const peerId = "12D3KooWEGzh4AcbJrfZMfQb63wncBUpscMEEyiMemSWzEnjVCPf";
      let nodeAddr = await this.dc?._getNodeAddr(peerId);
      if (!nodeAddr) {
        return [null, Errors.ErrNoDcPeerConnected];
      }
      const cid = await this._uploadLargeFileAdvanced(
        file,
        { offset: 0, chunkHashes: [] },
        pubkeyBytes,
        symKey,
        signal,
      );
      if (!cid) {
        return [resCid, Errors.ErrNoFileChose];
      }
      resCid = cid.toString();

      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, 60000);
      // 外部放弃时一并中断 stat，否则这里还会自己等满 60 秒
      const onExternalAbort = () => controller.abort();
      signal?.addEventListener("abort", onExternalAbort);
      let stats;
      try {
        throwIfAborted(signal);
        stats = await fs.stat(cid, {
          signal: controller.signal,
          extended: true,
        });
      } finally {
        clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onExternalAbort);
      }
      const dagFileSize = stats.dagSize ? Number(stats.dagSize) : 0;
      const fileClient = new FileClient(
        this.connectedDc.client,
        this.dcNodeClient,
        this.context,
      );
      // addFile can return the CID before StoreFile closes. Keep reporting
      // terminal failures through the callback even after the first reply.
      const storeController = new AbortController();
      const stopStore = () => storeController.abort();
      signal?.addEventListener("abort", stopStore, { once: true });
      let firstReply!: () => void;
      const started = new Promise<void>((resolve) => { firstReply = resolve; });
      let terminal = false;
      let failure: Error | undefined;
      const report = (status: UploadStatus, size: number, error?: Error) => {
        if (terminal) return;
        terminal = status !== UploadStatus.UPLOADING;
        failure = error;
        firstReply();
        try {
          onUpdateTransmitSize(status, size, error);
        } catch (cause) {
          console.warn("Upload progress callback failed", cause);
        }
      };
      void fileClient.storeFile(
        dagFileSize, blockHeight || 0, resCid, peerId, report, storeController.signal,
      ).catch((cause) => {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        report(UploadStatus.ERROR, 0, signal?.aborted ? Errors.ErrUploadAborted : error);
      }).finally(() => signal?.removeEventListener("abort", stopStore));
      await started;
      if (failure) return [null, failure];
      if (terminal) return [resCid, null];
      throwIfAborted(signal);
      try {
        await this.createTransferStreamWithRetry(
          nodeAddr, BrowserType.File, resCid, 1, signal,
        );
      } catch (error) {
        stopStore();
        if (failure) return [null, failure];
        if (terminal) return [resCid, null];
        throw error;
      }
      if (failure) return [null, failure];
    } catch (error) {
      console.warn("=========stream close", error);
      throw error;
    }
    return [resCid, null];
  }

  // 添加文件到本地节点
  async addFileInLocal(
    file: File,
    enkey: string,
  ): Promise<[string | null, Error | null]> {
    let resCid: CID | null = null;
    try {
      const symKey =
        enkey && enkey.length > 0 ? SymmetricKey.fromString(enkey) : null;
      const fs = unixfs(this.dcNodeClient);
      const pubkeyBytes = this.context.getPubkeyRaw();

      const cid = await this._uploadLargeFileAdvanced(
        file,
        { offset: 0, chunkHashes: [] },
        pubkeyBytes,
        symKey,
      );
      if (!cid) {
        return ["", Errors.ErrNoFileChose];
      }
      resCid = cid;
    } catch (error: any) {
      return ["", error];
    }
    return [resCid.toString(), null];
  }

  /**
   * Adds a folder to the DC network using browser FileList
   * @param folderInput - Files from a directory input element
   * @param enkey - Encryption key
   * @param updateTransmitCount - Callback for progress updates
   * @param vaccount - Optional virtual account
   * @returns Promise with CID string and error if any
   */
  async addFolder(
    fileList: FileList,
    enkey: string,
    updateTransmitCount: (
      status: UploadStatus,
      total: number,
      progress: number,
    ) => void,
    vaccount?: string,
  ): Promise<[string | null, Error | null]> {
    if (!this.connectedDc?.client) {
      return [null, Errors.ErrNoDcPeerConnected];
    }
    if (!this.connectedDc || !this.connectedDc.nodeAddr) {
      console.warn("=========Errors.ErrNoDcPeerConnected");
      return [null, Errors.ErrNoDcPeerConnected];
    }

    // this.dcNodeClient.libp2p.dialProtocol(this.connectedDc.nodeAddr, '/ipfs/bitswap/1.2.0')
    const blockHeight = await this.chainUtil.getBlockHeight();
    const peerId = getPeerIdString(this.connectedDc.nodeAddr);
    if (!peerId) {
      return [null, Errors.ErrNoPeerIdIsNull];
    }
    let nodeAddr = await this.dc?._getNodeAddr(peerId);
    if (!nodeAddr) {
      return [null, Errors.ErrNoDcPeerConnected];
    }
    try {
      if (!(await this.isAccessPeerIdBinded())) {
        // 检查当前连接的节点是否已经绑定到用户账户,没绑定,执行绑定
        const accountClient = new AccountClient(this.connectedDc.client);
        await accountClient.bindAccessPeerToUser(
          this.context,
          blockHeight ? blockHeight : 0,
          peerId,
        );
        //等待绑定信息上链,最多等待20秒
        let waitCount = 0;
        while (true) {
          if (await this.isAccessPeerIdBinded()) {
            break;
          }
          waitCount += 1;
          if (waitCount > 30) {
            return [null, new FileError("No access auth to peer")]; // 使用正确的错误返回格式
          }
          await sleep(1000); // 使用毫秒，等同于1秒
        }
      }
    } catch (error: any) {
      return [null, error];
    }

    try {
      const rootCID = await this.importFolder(fileList, enkey);
      const [fileCount, folderSize] = await this.countDirectoryBlocks(rootCID);
      const finalCid = rootCID.toString();

      // Sign folder data
      const serverPidBytes = new TextEncoder().encode(peerId);
      const sizeValue = uint64ToLittleEndianBytes(folderSize);
      const heightValue = uint32ToLittleEndianBytes(blockHeight || 0);
      const typeValue = uint32ToLittleEndianBytes(1); // Folder type = 1

      // Create signature payload
      let preSign = new TextEncoder().encode(finalCid);
      preSign = mergeUInt8Arrays(preSign, sizeValue) as any;
      preSign = mergeUInt8Arrays(preSign, heightValue) as any;
      preSign = mergeUInt8Arrays(preSign, typeValue) as any;
      preSign = mergeUInt8Arrays(preSign, serverPidBytes) as any;

      // Sign the data
      const signature = await this.context.sign(preSign);

      // Create file options
      const fileOptions = {
        signature,
        blockHeight: blockHeight || 0,
        fileSize: folderSize,
        fileCount: fileCount,
        pubkey: this.context.getPubkeyRaw(),
        vaccount: "",
      };

      if (vaccount) {
        fileOptions.vaccount = vaccount;
      }
      const client = this.connectedDc.client;
      if (!client?.peerAddr) return [null, Errors.ErrNoDcPeerConnected];
      const key = this.context.publicKey;
      if (!key) return [null, Errors.ErrPublicKeyIsNull];
      if (!client.token) {
        const token = await client.GetToken(
          this.context.appInfo.appId || "", key.string(), payload => this.context.sign(payload),
        );
        if (!token) return [null, GErrors.FAIL_TO_GET_TOKEN];
      }

      const fileClient = new FileClient(client, this.dcNodeClient, this.context);
      const controller = new AbortController();
      let transferring = false;
      // StoreFolder starts the pull. Only the node's terminal reply confirms storage.
      return await new Promise<[string | null, Error | null]>((resolve) => {
        const report = (status: UploadStatus, total: number, processed: number, error?: Error) => {
          if (controller.signal.aborted) return;
          if (status !== UploadStatus.UPLOADING) {
            controller.abort();
            resolve(status === UploadStatus.OK
              ? [finalCid, null]
              : [null, error ?? new FileError("目录上传失败")]);
          }
          try {
            updateTransmitCount(status, total, processed);
          } catch (cause) {
            console.warn("Folder progress callback failed", cause);
          }
          if (status === UploadStatus.UPLOADING && !transferring) {
            transferring = true;
            void this.createTransferStreamWithRetry(
              nodeAddr, BrowserType.File, finalCid, 1, controller.signal,
            ).catch(fail);
          }
        };
        const fail = (cause: unknown, status = UploadStatus.ERROR) => {
          const error = cause instanceof Error ? cause : new Error(String(cause));
          report(status, fileCount, 0, error);
        };
        void fileClient.storeFolder(
          finalCid, fileOptions, report, fail, controller.signal,
        ).catch(fail);
      });
    } catch (error) {
      console.warn("Folder upload failed:", error);
      return [null, error instanceof Error ? error : new Error(String(error))];
    }
  }

  /**
   * Adds a folder to the DC network using browser FileList
   * @param folderInput - Files from a directory input element
   * @param enkey - Encryption key
   * @returns Promise with CID string and error if any
   */
  async addFolderInLocal(
    fileList: FileList,
    enkey: string,
  ): Promise<[string | null, Error | null]> {
    try {
      const rootCID = await this.importFolder(fileList, enkey);
      return [rootCID.toString(), null];
    } catch (error) {
      return [null, error instanceof Error ? error : new Error(String(error))];
    }
  }

  /**
   * Creates a custom FileList object from file paths and contents
   * @param filesMap - Map of file paths to content (string or Uint8Array)
   * @param rootFolderName - Optional root folder name (defaults to "upload")
   * @returns A FileList-like object that can be used with addFolder
   */
  createCustomFileList(
    filesMap:
      | Map<string, string | Uint8Array | ArrayBuffer>
      | Record<string, string | Uint8Array | ArrayBuffer>,
    rootFolderName: string = "upload",
  ): FileList {
    // Convert object to Map if needed
    const filesMapObj =
      filesMap instanceof Map ? filesMap : new Map(Object.entries(filesMap));

    // Create File objects with proper webkitRelativePath
    const files: File[] = [];

    filesMapObj.forEach((content, path) => {
      // Ensure path starts with rootFolderName
      const fullPath = path.startsWith(rootFolderName + "/")
        ? path
        : `${rootFolderName}/${path}`;

      // Convert content to proper format
      let fileContent: Blob;
      if (typeof content === "string") {
        fileContent = new Blob([content], { type: "text/plain" });
      } else {
        fileContent = new Blob([content as any]);
      }

      // Create File object with webkitRelativePath
      // const file = new File([fileContent], path.split("/").pop() || "unnamed", {
      //   type: "application/octet-stream",
      // }) as File & { webkitRelativePath: string };
      const file = Object.defineProperty(
        new File([fileContent], path.split("/").pop() || "unnamed", {
          type: "application/octet-stream",
        }),
        "webkitRelativePath",
        {
          value: fullPath,
          writable: false,
        },
      );

      // Set webkitRelativePath property
      // file.webkitRelativePath = fullPath;

      files.push(file);
    });

    // Create a FileList-like object
    const fileListObj: Record<string, any> = {
      length: files.length,
      item(index: number): File {
        if (index < 0 || index >= files.length) {
          return null as any; // Return null for out-of-bounds index
        }
        return files[index]!;
      },
      [Symbol.iterator](): Iterator<File> {
        let index = 0;
        return {
          next(): IteratorResult<File> {
            if (index < files.length) {
              return { value: files[index++]!, done: false };
            } else {
              return { value: null as any, done: true };
            }
          },
        };
      },
    };

    // Add files with their indices as keys
    files.forEach((file, index) => {
      fileListObj[index] = file;
    });

    const fileList = fileListObj as unknown as FileList;

    return fileList;
  }

  private async importFolder(fileList: FileList, enkey: string): Promise<CID> {
    const root = this.extractRootFolderName(fileList);
    const owner = await crypto.subtle.digest("SHA-256", this.context.getPubkeyRaw() as any);
    const paths = new Set<string>();
    const source = [];
    for (const file of Array.from(fileList)) {
      if (file.name === "dc_ownuser") continue;
      const path = file.webkitRelativePath || `${root}/${file.name}`;
      if (!path.startsWith(root + "/") || paths.has(path)) {
        throw new FileError(`Invalid or duplicate folder path: ${path}`);
      }
      paths.add(path);
      source.push({ path, content: this.folderFileContent(file, enkey) });
    }
    source.push({ path: root + "/dc_ownuser", content: new Uint8Array(owner) });

    let rootCID: CID | undefined;
    for await (const entry of unixfs(this.dcNodeClient).addAll(source, dcImportOptions())) {
      if (entry.path === root) rootCID = entry.cid;
    }
    if (!rootCID) throw new FileError("Failed to find root directory CID");
    return rootCID;
  }

  // Delay opening each stream until the importer requests that file.
  private async *folderFileContent(file: File, enkey: string) {
    yield* this.streamToAsyncIterable(this.fileToStream(file, enkey));
  }

  private fileToStream(file: File, enkey: string): ReadableStream<Uint8Array> {
    const symKey = enkey ? SymmetricKey.fromString(enkey) : null;
    const chunkSize = 3 << 20; // 3MB chunks
    let offset = 0;

    return new ReadableStream<Uint8Array>({
      async pull(streamController) {
        if (offset >= file.size) {
          streamController.close();
          return;
        }

        try {
          const chunk = file.slice(offset, offset + chunkSize);
          const content = new Uint8Array(await chunk.arrayBuffer());
          const output =
            symKey && file.name !== "dc_ownuser"
              ? await symKey.encrypt(content)
              : content;
          offset += chunkSize;
          streamController.enqueue(output);
        } catch (error) {
          streamController.error(error);
        }
      },
    });
  }
  /**
   * Counts all blocks recursively in a directory structure
   * @param rootCID - The CID of the root directory
   * @returns Promise with the total block count
   */
  async countDirectoryBlocks(rootCID: CID): Promise<[number, number]> {
    try {
      const fs = unixfs(this.dcNodeClient);

      // Get stats for the root directory itself
      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, 60000);
      let rootStats;
      try {
        rootStats = await fs.stat(rootCID, {
          signal: controller.signal,
          extended: true,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      const totalBlocks = rootStats.blocks ? Number(rootStats.blocks) : 0;
      const totalSize = rootStats.dagSize ? Number(rootStats.dagSize) : 0;
      return [totalBlocks, totalSize];
    } catch (error) {
      console.warn("Error counting directory blocks:", error);
      throw error;
    }
  }
  /**
   * Extract the root folder name from a FileList
   */
  private extractRootFolderName(files: FileList): string {
    if (files.length === 0) return "root";

    const path = files[0]!.webkitRelativePath || files[0]!.name;
    const parts = path.split("/");

    return parts[0] || "root";
  }

  /**
   * Create a folder in IPFS
   */
  private async createFolderInIpfs(folderName: string): Promise<CID> {
    const fs = unixfs(this.dcNodeClient);
    const dirCid = await fs.addDirectory({
      path: folderName,
    });
    return dirCid;
  }

  /**
   * Calculate the size of all files in a folder
   */
  private calculateFolderSize(files: FileList): number {
    let totalSize = 0;
    for (let i = 0; i < files.length; i++) {
      totalSize += files[i]!.size;
    }
    return totalSize;
  }

  /**
   * Adds a file to MFS file system folder with optional encryption
   * @param parentDir - The parent directory in MFS
   * @param dirPath - The directory path
   * @param fileName - The name of the file
   * @param enkey - Optional encryption key
   * @returns Promise with result or error
   */
  async addFileToMfsFolder(
    parentDir: any, // MFS Directory type (replace with actual type)
    dirPath: string,
    fileName: File,
    enkey: string,
  ): Promise<[string | null, Error | null]> {
    try {
      const fs = unixfs(this.dcNodeClient);
      const cid = await fs.addByteStream(
        this.folderFileContent(fileName, enkey),
        dcImportOptions(),
      );

      // Add to parent directory in MFS
      await parentDir.addChild(fileName.name, cid);
      await parentDir.flush();

      return [cid.toString(), null];
    } catch (error) {
      return [null, error instanceof Error ? error : new Error(String(error))];
    }
  }

  // Helper to compute block count from fs.stat result with fallbacks
  private getBlocksCountFromStats(stats: any): number {
    // Only support latest stat shape: expect `blocks` to be provided by unixfs.stat
    try {
      if (Array.isArray((stats as any).blockSizes)) {
        return (stats as any).blockSizes.length;
      }
      const maybeBlocks = (stats as any).blocks;
      if (typeof maybeBlocks === "number") {
        return Number(maybeBlocks);
      }
      // If `blocks` is absent, return 0 (no backward compatibility logic)
      return 0;
    } catch (err) {
      console.warn("getBlocksCountFromStats error:", err);
      return 0;
    }
  }

  // Helper method to convert a ReadableStream to AsyncIterable
  private async *streamToAsyncIterable(
    stream: ReadableStream<Uint8Array>,
  ): AsyncGenerator<Uint8Array> {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async *chunkGenerator(stream: Stream): AsyncGenerator<Uint8Array> {
    // 兼容: 优先检查 .source, 否则直接迭代 stream
    const s = stream as any;
    const iteratorSrc = s.source || s;

    if (!iteratorSrc[Symbol.asyncIterator]) {
      console.warn("Stream source is not async iterable", stream);
      return;
    }

    const iterator = iteratorSrc[Symbol.asyncIterator]();
    while (true) {
      try {
        const { done, value } = await iterator.next();
        if (done) break;
        const res = value instanceof Uint8ArrayList ? value.subarray() : value;
        yield res;
      } catch (err) {
        console.warn("chunkGenerator error:", err);
      }
    }
  }

  /**
   * 组装 CustomMessage 数据到 Uint8Array
   * @param message - CustomMessage 包含消息的基本结构
   * @returns Uint8Array - 序列化后的数据
   */
  assembleCustomMessage(message: CustomMessage): Uint8Array {
    // Step 1: header部分（1字节类型 + 2字节版本号 + 4字节payload长度）
    const headerLength = 7; // Header固定长度：1字节Type + 2字节Version + 4字节Payload长度
    const payloadLength = message.payload.byteLength;

    const buffer = new Uint8Array(headerLength + payloadLength);

    buffer[0] = message.type;
    buffer[1] = (message.version >> 8) & 0xff;
    buffer[2] = message.version & 0xff;
    buffer[3] = (payloadLength >> 24) & 0xff;
    buffer[4] = (payloadLength >> 16) & 0xff;
    buffer[5] = (payloadLength >> 8) & 0xff;
    buffer[6] = payloadLength & 0xff;

    // Step 5: 设置 Payload 数据
    buffer.set(message.payload, headerLength);

    return buffer;
  }
  parseMessage(
    data: Uint8Array,
  ): { type: number; version: number; payload: Uint8Array } | null {
    if (data.length < 7) {
      return null;
    }

    // 第 1 字节: 消息类型
    const type = data[0]!;

    // 第 2 和 3 字节: 版本号（大端序）
    const version = (data[1]! << 8) | data[2]!; // 手动处理大端序

    // 第 4 至 7 字节: payload 长度（大端序）
    const payloadLength =
      (data[3]! << 24) | (data[4]! << 16) | (data[5]! << 8) | data[6]!;

    // 验证数据完整性
    if (data.length < 7 + payloadLength) {
      return null;
    }

    // 提取 payload
    const payload = data.slice(7, 7 + payloadLength); // 提取负载数据

    return {
      type,
      version,
      payload,
    };
  }

  /**
   * 获取文件夹下的所有文件,包括内容（支持多级目录递归）
   * @param cid 根目录的CID
   * @param decryptKey 解密密钥
   * @param recursive 是否递归获取子目录，默认true
   * @returns 文件列表；Size 为 UnixFS 存储字节数（目录为0，加密文件包含分块开销）
   */
  async getFolderFileListWithContent(
    cid: string,
    decryptKey: string,
    recursive: boolean = true,
    peerAddr: string = "",
  ): Promise<
    [
      Array<{
        Name: string;
        Type: number;
        Size: number;
        Hash: string;
        Path: string;
        Content?: Uint8Array;
      }> | null,
      Error | null,
    ]
  > {
    if (peerAddr) {
      try {
        // 建立链接
        const nodeAddr = await this.dc?.connectToPeerWithAddr(peerAddr);
        if (!nodeAddr) {
          return [null, Errors.ErrBuildServerConnect];
        }
      } catch (error) {
        console.warn("Error connecting to peer:", error);
        return [
          null,
          error instanceof Error ? error : new Error(String(error)),
        ];
      }
    }
    const [fileList, err] = await this.getFolderFileList(
      cid,
      peerAddr ? cidNeedConnect.NOT_NEED : cidNeedConnect.NEED,
      recursive,
    );
    if (err || !fileList) return [null, err];
    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      if (file?.Type === 0) {
        if (file?.Name == "dc_ownuser") {
          continue;
        }
        const content = await this.getFileFromDc(
          file.Hash,
          decryptKey,
          cidNeedConnect.NOT_NEED,
          true,
        ); //和目录同节点,无需连接
        if (!content) {
          return [null, Errors.ErrNoFileChose];
        }
        file.Content = content;
      }
    }
    return [fileList, null];
  }

  /**
   * 获取文件夹下的文件列表（支持多级目录递归）
   * @param cid 根目录的CID
   * @param flag 是否需要连接节点
   * @param recursive 是否递归获取子目录，默认true
   * @returns 文件列表；Size 为 UnixFS 存储字节数（目录为0，加密文件包含分块开销）
   */
  async getFolderFileList(
    cid: string,
    flag?: number,
    recursive: boolean = true,
  ): Promise<
    [
      Array<{
        Name: string;
        Type: number;
        Size: number;
        Hash: string;
        Path: string;
        Content?: Uint8Array;
      }> | null,
      Error | null,
    ]
  > {
    try {
      const id = CID.parse(cid);
      if (flag !== cidNeedConnect.NOT_NEED) {
        const [multiAddrs, peers] = await this.dc?._connectToObjNodes(cid);
        if (!multiAddrs && peers) {
          // 有peers但是没有multiaddrs
          return [null, Errors.ErrNoDcPeerConnected];
        }
      }

      const fs = unixfs(this.dcNodeClient);
      const fileNodes: Array<{
        Name: string;
        Type: number;
        Size: number;
        Hash: string;
        Path: string;
        Content?: Uint8Array; // 可选内容字段，用于存储文件内容
      }> = [];

      // 整次递归共享无活动超时；子目录有进展时也会续期，避免父目录误超时。
      const controller = new AbortController();
      let timeoutId = setTimeout(() => controller.abort(), 60000);
      const resetTimeout = () => {
        clearTimeout(timeoutId);
        timeoutId = setTimeout(() => controller.abort(), 60000);
      };

      // 递归获取目录内容的内部函数
      const traverseDirectory = async (
        dirCid: CID,
        currentPath: string = "",
      ) => {
        for await (const entry of fs.ls(dirCid, {
          signal: controller.signal,
        })) {
          resetTimeout();
          const { name, cid: entryCid } = entry;
          if (name === "." || name === ".." || name === "dc_ownuser") {
            continue; // 跳过当前目录和上级目录
          }

          // Helia 的 ls 条目只保证包含 cid/name/path，类型和大小需通过 stat 获取。
          const stats = await fs.stat(entryCid, {
            signal: controller.signal,
          });
          resetTimeout();
          const isDirectory = stats.type === "directory";
          if (stats.size > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error(`UnixFS 文件过大，无法安全表示大小: ${name}`);
          }

          // 构建完整路径
          const fullPath = currentPath ? `${currentPath}/${name}` : name;

          // 构造文件信息对象
          const fileInfo = {
            Name: name,
            Type: isDirectory ? 1 : 0, // 0-文件 1-目录
            // UnixFS 目录本身没有可用的内容大小；文件返回存储字节数。
            Size: isDirectory ? 0 : Number(stats.size),
            Hash: entryCid.toString(),
            Path: fullPath,
          };

          fileNodes.push(fileInfo);

          // 如果是目录且需要递归，则继续遍历子目录
          if (isDirectory && recursive) {
            await traverseDirectory(entryCid, fullPath);
          }
        }
      };

      // 开始遍历
      try {
        await traverseDirectory(id);
        return [fileNodes, null];
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (error) {
      console.warn("获取文件夹列表失败:", error);
      return [null, error instanceof Error ? error : new Error(String(error))];
    }
  }

  // 从dc网络获取指定文件
  // flag 是否需要连接节点，0-需要，1-不需要
  getFileFromDc = async (
    cid: string,
    decryptKey: string,
    flag?: number,
    folderFlag?: boolean,
  ): Promise<Uint8Array | null> => {
    if (flag !== cidNeedConnect.NOT_NEED) {
      const [multiAddrs, peers] = await this.dc?._connectToObjNodes(cid);
      if (!multiAddrs && peers) {
        // 有peers但是没有multiaddrs
        return null;
      }
      // 没有peers
      if (!peers) {
        try {
          const timeoutPromise = new Promise((resolve) =>
            setTimeout(resolve, 60000, "Timeout"),
          );
          const getPromise = this.getFileFromDcContent(
            cid,
            decryptKey,
            folderFlag,
          );
          const result = await Promise.race([timeoutPromise, getPromise]);
          if (result === "Timeout") {
            return null;
          }
          if (result) {
            return result as Uint8Array;
          }
          return null;
        } catch (error) {
          return null;
        }
      }
    }
    return this.getFileFromDcContent(cid, decryptKey, folderFlag);
  };

  getFileFromDcWithPeerAddr = async (
    cid: string,
    decryptKey: string,
    peerAddr: string,
    options?: PeerFileOptions,
  ): Promise<[Uint8Array | null, Error | null]> => {
    let releaseTransport: (() => void) | undefined;
    let providerAddr: Multiaddr | undefined;
    try {
      // 构建产物拉取直接影响当前预览，按前台传输登记。否则 production 中更快的
      // effect/worker 会让它与 ThreadDB push、区块回推同时挤同一个 Helia/libp2p
      // 节点；连续 abort Bitswap 请求后往往只有整页刷新重建 Helia 才恢复。
      releaseTransport = await this.dc.acquireForegroundTransport(
        options?.signal,
      );
      // 建立链接：连接失败必须快速失败，不能带着未连接状态去拉取
      try {
        const nodeAddr = await this.dc?.connectToPeerWithAddr(peerAddr, {
          forceReconnect: options?.forceReconnect,
          signal: options?.signal,
        });
        if (!nodeAddr) {
          return [null, Errors.ErrBuildServerConnect];
        }
        providerAddr = nodeAddr;
      } catch (error) {
        if (!options?.signal?.aborted) {
          console.warn("Error connecting to build server:", error);
        }
        return [
          null,
          options?.signal?.aborted
            ? new FileError("get file from dc aborted")
            : Errors.ErrBuildServerConnect,
        ];
      }
      // 走会抛错的实现：调用方需要区分「块拉不到」「超时」「主动取消」，
      // 老的 getFileFromDcContent 会把它们都吞成 null，返回 [null, null]。
      const fileContent = await this.fetchFileFromDcContent(
        cid,
        decryptKey,
        false,
        options?.signal,
        providerAddr,
        options?.onBlockReceived,
      );
      return [fileContent, null];
    } catch (error: any) {
      // 调用方自己取消（切换预览、点刷新、重试前中止上一次）是预期路径，
      // 按 warn 打出来会和真正拉不到块的故障混在一起，无法排查。
      if (!options?.signal?.aborted) {
        console.warn("getFileFromDcWithPeerAddr error", error, "cid:", cid);
      }
      return [
        null,
        error instanceof Error
          ? error
          : new FileError(`get file from dc failed: ${String(error)}`),
      ];
    } finally {
      releaseTransport?.();
    }
  };

  getFileFromDcContent = async (
    cid: string,
    decryptKey: string,
    folderFlag?: boolean,
    externalSignal?: AbortSignal,
  ): Promise<Uint8Array | null> => {
    try {
      return await this.fetchFileFromDcContent(
        cid,
        decryptKey,
        folderFlag,
        externalSignal,
      );
    } catch (error) {
      console.warn("getFileFromDcContent error", error);
      return null;
    }
  };

  /**
   * 预取整棵 unixfs DAG 到本地 blockstore：先拿根块，再逐层拉子块。
   *
   * 直接交给 fs.cat 有三个问题，预览产物（十几 MB 的单文件）上全会踩到：
   * 1) exporter 的 walkDAG 用 it-parallel 且没传 blockReadConcurrency，默认并发是
   *    Infinity——一个 15MB 的文件会一次性向同一个节点 want 60 个块，全挤在一条
   *    yamux 连接上队头阻塞；
   * 2) 根块拿不到时只能一路挂到 60s 空闲超时，可根块没到根本什么都开始不了；
   * 3) 任意一块出错，整个流被 end 掉，已到的块虽然还在 blockstore 里，
   *    整次遍历仍要从头再走一遍。
   *
   * 这里只负责把块搬进本地 blockstore，字节拼装仍旧交给 fs.cat（那时它读到的全是
   * 本地块，不再发起网络请求），所以不必复刻 unixfs 的分块语义，顺着 dag-pb 的
   * Links 走即可。
   *
   * 块持久化在 IDBBlockstore 里，中途失败后上层重试会跳过已经拿到的块，
   * 天然就是「只重拉没成功的那块」。
   */
  private async prefetchFileDag(
    rootCid: CID,
    signal: AbortSignal,
    onProgress?: (blockCid: string) => void,
    providerAddr?: Multiaddr,
  ): Promise<void> {
    const blockstore = this.dcNodeClient?.blockstore;
    if (!blockstore) {
      throw Errors.ErrDcNodeNotInitialized;
    }

    // 只用于排障：块数少却很慢说明是链路问题，块数多说明产物本身太大。
    let fetched = 0;
    let reused = 0;
    let direct = !!providerAddr && !!this.dcNodeClient.libp2p?.dialProtocol;

    // 把父 signal 的取消传导到子 controller，返回解绑函数。
    const linkAbort = (
      parent: AbortSignal,
      child: AbortController,
    ): (() => void) => {
      const onAbort = () => child.abort();
      if (parent.aborted) {
        child.abort();
      } else {
        parent.addEventListener("abort", onAbort, { once: true });
      }
      return () => parent.removeEventListener("abort", onAbort);
    };

    // 可被取消的等待，用于重试退避。
    const delay = (ms: number, abortSignal: AbortSignal): Promise<void> =>
      new Promise<void>((resolve) => {
        if (abortSignal.aborted) {
          resolve();
          return;
        }
        const done = () => {
          clearTimeout(timer);
          abortSignal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        abortSignal.addEventListener("abort", done, { once: true });
      });

    const loadBlock = async (
      target: CID,
      timeoutMs: number,
      attempts: number,
      role: string,
      abortSignal: AbortSignal,
    ): Promise<Uint8Array> => {
      // blockstore.get 返回的是 AwaitIterable（块可能分片产出），要先收拢成字节。
      const readBlock = async (
        blockSignal: AbortSignal,
        useProviderSession: boolean,
      ): Promise<Uint8Array> => {
        if (blockSignal.aborted) throw new FileError("fetch dag aborted");
        if (useProviderSession && providerAddr && direct) {
          const bytes = await readBuilderBlock(
            this.dcNodeClient.libp2p, providerAddr, target, blockSignal,
          );
          if (blockSignal.aborted) throw new FileError("fetch dag aborted");
          if (bytes) {
            await blockstore.put(target, bytes, { signal: blockSignal });
            if (blockSignal.aborted) throw new FileError("fetch dag aborted");
            return bytes;
          }
          direct = false;
        }
        const sessionBlockstore =
          useProviderSession && providerAddr
            ? blockstore.createSession(target, {
                providers: [providerAddr],
                minProviders: 1,
                maxProviders: 1,
                signal: blockSignal,
              })
            : undefined;
        try {
          const bytes = await iterableToUint8Array(
            (sessionBlockstore ?? blockstore).get(target, {
              signal: blockSignal,
            }) as AsyncIterable<Uint8Array>,
          );
          if (blockSignal.aborted) throw new FileError("fetch dag aborted");
          return bytes;
        } finally {
          sessionBlockstore?.close();
        }
      };

      // 已经落到本地的块直接读：上一次失败留下的进度就是在这里被复用的，
      // 「只重拉没成功的那块」靠的是这一步，不必再走超时/重试那套。
      let isLocal = false;
      try {
        isLocal = await waitForBlock(abortSignal, async () => blockstore.has(target, { signal: abortSignal }));
      } catch (hasError) {
        isLocal = false;
      }
      if (isLocal) {
        try {
          const block = await waitForBlock(abortSignal, () => readBlock(abortSignal, false));
          if (providerAddr) await verifyBuilderBlock(target, block);
          reused += 1;
          return block;
        } catch (localError) {
          // 切换预览或超时引起的取消不能当作本地块损坏。
          if (abortSignal.aborted || (localError as Error)?.name === "AbortError") {
            throw localError;
          }
          // 本地读失败（IDB 被清理、块损坏）不能让整棵树失败，退回网络路径重取。
          console.warn(
            "prefetchFileDag: local block unreadable, refetching",
            "cid:",
            target.toString(),
            "error:",
            localError,
          );
          try {
            await waitForBlock(abortSignal, async () => blockstore.delete(target, { signal: abortSignal }));
          } catch (deleteError) {
            console.warn(
              "prefetchFileDag: failed to remove unreadable local block",
              "cid:",
              target.toString(),
              "error:",
              deleteError,
            );
          }
        }
      }

      let lastError: unknown;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (abortSignal.aborted) {
          throw new FileError(`fetch dag aborted: ${rootCid.toString()}`);
        }
        // 每次尝试自己一个超时；外层取消时一并中断。
        const attemptController = new AbortController();
        const detachAttempt = linkAbort(abortSignal, attemptController);
        const timer = setTimeout(() => attemptController.abort(), timeoutMs);
        try {
          const block = await waitForBlock(attemptController.signal, () =>
            readBlock(attemptController.signal, true),
          );
          if (attemptController.signal.aborted) throw new FileError("fetch dag aborted");
          // 有进展就给上层的空闲计时器续期，避免慢但在动的传输被误判超时。
          fetched += 1;
          onProgress?.(target.toString());
          return block;
        } catch (error) {
          if (abortSignal.aborted || error instanceof MissingBuilderBlock) throw error;
          // Give the standard exchange a chance if the direct stream stalls.
          if (attemptController.signal.aborted) {
            direct = false;
            timeoutMs = providerAddr ? peerChildTimeoutMs : dagChildTimeoutMs;
          }
          lastError = error;
          console.warn(
            `prefetchFileDag: ${role} block failed`,
            "cid:",
            target.toString(),
            "attempt:",
            attempt,
            "error:",
            error,
          );
        } finally {
          clearTimeout(timer);
          detachAttempt();
        }
        if (attempt < attempts && !abortSignal.aborted) {
          await delay(dagRetryBackoffMs * attempt, abortSignal);
        }
      }
      throw new FileError(
        `fetch dag ${role} block failed after ${attempts} attempts: ${target.toString()} (${
          lastError instanceof Error ? lastError.message : String(lastError)
        })`,
      );
    };

    // 只有 dag-pb 节点才有子链接，raw 块就是内容本身。
    const linksOf = (cid: CID, block: Uint8Array): dagPb.PBLink[] => {
      if (cid.code !== dagPb.code) {
        return [];
      }
      try {
        return dagPb.decode(block).Links;
      } catch (decodeError) {
        console.warn(
          "prefetchFileDag: decode dag-pb failed, treated as leaf",
          "cid:",
          cid.toString(),
          "error:",
          decodeError,
        );
        return [];
      }
    };

    // 同一个块可能被多处引用（目录里重复文件、相同分块），只走一次。
    const seen = new Set<string>([rootCid.toString()]);
    const collectLinks = (links: dagPb.PBLink[], into: CID[]): void => {
      for (const link of links) {
        const key = link.Hash.toString();
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        into.push(link.Hash);
      }
    };

    const rootBlock = await loadBlock(
      rootCid,
      providerAddr ? peerRootTimeoutMs : dagRootTimeoutMs,
      dagRootAttempts,
      "root",
      signal,
    );

    const rootLinks = linksOf(rootCid, rootBlock);
    // 目录节点的 link 都带 Name（文件名），文件分块的 link 是匿名的。调用方把目录
    // CID 当文件传进来时（getFile 用错），预取整棵目录树只是白等几十秒——交回
    // fs.cat，让它按「这不是文件」立刻报错。
    if (rootLinks.some((link) => (link.Name ?? "") !== "")) {
      console.warn(
        "prefetchFileDag: root looks like a directory, skip prefetch",
        "cid:",
        rootCid.toString(),
      );
      return;
    }

    // 新旧布局的树深可能不同，逐层解析子链接并限制层内并发。
    const level0: CID[] = [];
    collectLinks(rootLinks, level0);
    let level: CID[] = level0;
    while (level.length > 0) {
      const currentLevel = level;
      const nextLevel: CID[] = [];
      let cursor = 0;
      const failures: unknown[] = [];
      const siblings = new AbortController();
      const detach = linkAbort(signal, siblings);

      const worker = async (): Promise<void> => {
        while (cursor < currentLevel.length && !siblings.signal.aborted) {
          const childCid = currentLevel[cursor];
          cursor += 1;
          if (!childCid) {
            continue;
          }
          try {
            const block = await loadBlock(
              childCid,
              providerAddr ? peerChildTimeoutMs : dagChildTimeoutMs,
              dagChildAttempts,
              "child",
              siblings.signal,
            );
            collectLinks(linksOf(childCid, block), nextLevel);
          } catch (error) {
            if (!siblings.signal.aborted) {
              failures.push(error);
              siblings.abort();
            }
          }
        }
      };

      await Promise.all(
        Array.from(
          { length: Math.min(dagBlockConcurrency, currentLevel.length) },
          () => worker(),
        ),
      );
      detach();
      if (signal.aborted) throw new FileError("fetch dag aborted");
      if (failures.length > 0) {
        throw failures[0];
      }
      level = nextLevel;
    }

    console.debug(
      "prefetchFileDag: done",
      "cid:",
      rootCid.toString(),
      "fetched:",
      fetched,
      "reused:",
      reused,
    );
  }

  // 真正的拉取实现：失败必须抛出真实原因（helia 的 LoadBlockFailedError、空闲超时、
  // CID 非法等）。老实现把这些统一 catch 成 null，调用方只能拿到 [null, null]，
  // 既分不清「块拉不到」和「连接断了」，上层也只能合成一条空错误文案。
  // getFileFromDcContent 保留「失败返回 null」的旧语义给已有调用方，
  // 需要错误原因的走这个方法（如 getFileFromDcWithPeerAddr）。
  fetchFileFromDcContent = async (
    cid: string,
    decryptKey: string,
    folderFlag?: boolean,
    externalSignal?: AbortSignal,
    providerAddr?: Multiaddr,
    onBlockReceived?: PeerFileOptions["onBlockReceived"],
  ): Promise<Uint8Array> => {
    // 1. 验证 dcNodeClient
    if (!this.dcNodeClient) {
      throw Errors.ErrDcNodeNotInitialized;
    }

    // 2. 验证 cid 参数
    if (!cid) {
      throw Errors.ErrCidIsNull;
    }

    // 3. 解析 CID
    let cidObj: CID;
    try {
      // 首先检查是否已经是 CID 对象
      const asCID = CID.asCID(cid);
      if (asCID) {
        cidObj = asCID;
      } else if (typeof cid === "string") {
        // 清理字符串并解析
        const cleanCid = cid.trim();
        if (!cleanCid) {
          throw Errors.ErrCidIsNull;
        }
        cidObj = CID.parse(cleanCid);
      } else {
        throw new FileError(`invalid cid type: ${typeof cid}`);
      }
    } catch (parseError) {
      if (parseError instanceof FileError) {
        throw parseError;
      }
      throw new FileError(
        `cid parse failed: ${String(cid)} (${
          parseError instanceof Error ? parseError.message : String(parseError)
        })`,
      );
    }

    // 4. 获取文件流
    const fs = unixfs(this.dcNodeClient);
    let stream: any;
    const controller = new AbortController();
    let timeoutId: any;
    // 空闲超时和外部取消都会 abort 同一个 controller，底层只会抛出语义模糊的
    // AbortError；这里记录触发原因，才能把「等块超时」和「调用方主动取消」分开报。
    const idleTimeoutMs = providerAddr ? peerIdleTimeoutMs : 60000;
    let idleTimedOut = false;
    const resetTimeout = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        idleTimedOut = true;
        controller.abort();
        console.warn("getFileFromDcContent: timeout fetching cid", cid);
      }, idleTimeoutMs);
    };

    // 外部超时/取消信号联动：外层 abort 时真正中断底层 cat，避免“僵尸拉取”占用连接
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }
    const detachExternalAbort = () => {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    };

    // 把底层异常翻译成上层能直接展示、也能做关键字匹配的错误
    const describeFailure = (error: unknown): Error => {
      if (idleTimedOut) {
        return new FileError(
          `fetch dc content timeout after ${idleTimeoutMs}ms: ${cidObj.toString()}`,
        );
      }
      if (externalSignal?.aborted) {
        return new FileError(
          `fetch dc content aborted: ${cidObj.toString()}`,
        );
      }
      if (error instanceof Error) {
        return error;
      }
      return new FileError(
        `fetch dc content failed: ${cidObj.toString()} ${String(error)}`,
      );
    };

    try {
      resetTimeout();
      // 先把整棵 DAG 搬到本地（根块短超时快重试 + 子块有界并发 + 逐块重试），
      // 之后 fs.cat 读到的全是本地块。
      await this.prefetchFileDag(
        cidObj,
        controller.signal,
        (blockCid) => {
          resetTimeout();
          try {
            onBlockReceived?.(blockCid);
          } catch (error) {
            console.warn("onBlockReceived failed", error);
          }
        },
        providerAddr,
      );
      if (controller.signal.aborted) throw new FileError("fetch dag aborted");
    } catch (prefetchError) {
      clearTimeout(timeoutId);
      detachExternalAbort();
      // 这里是在主 try/finally 之前抛出的，收尾要自己做一遍。
      controller.abort();
      console.warn(
        "getFileFromDcContent: prefetch dag failed",
        "error:",
        prefetchError,
        "cid:",
        cidObj.toString(),
      );
      throw describeFailure(prefetchError);
    }

    try {
      resetTimeout();
      // 兼容处理：转换为字符串传入，解决 multiformats/cid 版本不一致导致的 instanceof 检查失败问题
      // @ts-ignore
      stream = fs.cat(cidObj.toString(), {
        signal: controller.signal,
        // 兜底：万一有块没被预取覆盖（未知 codec 等），也不要退回 exporter
        // 默认的无限并发。
        blockReadConcurrency: dagBlockConcurrency,
      });
    } catch (catError) {
      clearTimeout(timeoutId);
      detachExternalAbort();
      console.warn(
        "getFileFromDcContent: fs.cat failed",
        "error:",
        catError,
        "cid:",
        cidObj.toString(),
      );
      throw describeFailure(catError);
    }

    let waitBuffer = new Uint8Array(0);
    const fileChunks: Uint8Array[] = [];
    let headDealed = false;

    const encryptextLen = (3 << 20) + NonceBytes + TagBytes;
    const headerLen = 32;

    try {
      for await (const chunk of stream) {
        if (controller.signal.aborted) throw new FileError("fetch dc content aborted");
        resetTimeout();
        waitBuffer = mergeUInt8Arrays(waitBuffer, chunk) as any;

        // 1. 处理头部 (仅处理一次)
        if (!headDealed && !folderFlag) {
          if (waitBuffer.length >= headerLen) {
            // 检查头部标识 $$dcfile$$
            const isDcFile = compareByteArrays(
              waitBuffer.subarray(0, 10),
              new TextEncoder().encode("$$dcfile$$"),
            );

            if (isDcFile) {
              // 是标准头部，移除32字节头部
              waitBuffer = waitBuffer.subarray(headerLen);
            }
            // 标记头部已处理
            headDealed = true;
          } else {
            // 数据不足以判断头部，继续读取下一块
            continue;
          }
        }

        // 2. 处理内容分块解密
        while (waitBuffer.length >= encryptextLen) {
          const encryptBuffer = waitBuffer.subarray(0, encryptextLen);
          waitBuffer = waitBuffer.subarray(encryptextLen);

          if (decryptKey) {
            const decrypted = await decryptContent(encryptBuffer, decryptKey);
            fileChunks.push(decrypted);
          } else {
            fileChunks.push(encryptBuffer);
          }
        }
      }

      // 3. 处理剩余数据
      if (waitBuffer.length > 0) {
        if (decryptKey) {
          const decrypted = await decryptContent(waitBuffer, decryptKey);
          fileChunks.push(decrypted);
        } else {
          fileChunks.push(waitBuffer);
        }
      }

      if (controller.signal.aborted) throw new FileError("fetch dc content aborted");
      return concatenateUint8Arrays(...fileChunks);
    } catch (error) {
      throw describeFailure(error);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      detachExternalAbort();
      controller.abort();
      if (stream && typeof stream.return === "function") {
        try {
          await stream.return();
        } catch (closeError) {
          console.warn("getFileFromDcContent: stream close failed", closeError);
        }
      }
    }
  };
  /**
   * 创建可随机访问的文件流
   */
  async createSeekableFileStream(
    cid: string,
    decryptKey: string,
    flag?: number,
    folderFile: boolean = false,
  ): Promise<SeekableFileStream | null> {
    // 连接到节点
    if (flag !== cidNeedConnect.NOT_NEED) {
      const [multiAddrs, peers] = await this.dc?._connectToObjNodes(cid);
      if (!multiAddrs && peers) {
        // 有peers但是没有multiaddrs
        return null;
      }
    }

    const fs = unixfs(this.dcNodeClient);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, 60000);

    try {
      // 读取头信息
      const headerData = await iterableToUint8Array(
        // @ts-ignore
        fs.cat(cid, {
          offset: 0,
          length: 32,
          signal: controller.signal,
        }),
      );
      // 检查是否有DC文件头
      const hasHeader =
        !folderFile &&
        headerData.length >= 32 &&
        compareByteArrays(
          headerData.subarray(0, 10),
          new TextEncoder().encode(dcFileHead),
        );

      let fileSize: number;
      if (hasHeader) {
        fileSize = this.readUint64BE(headerData, 24);
      } else {
        // 目录上传的文件没有 DC 文件头，必须从 UnixFS 元数据获取存储大小。
        // 加密目录文件按 3 MiB 分块，每块包含 nonce 和认证标签开销。
        const stats = await fs.stat(CID.parse(cid), {
          signal: controller.signal,
        });
        const storedSize = Number(stats.size);
        if (!Number.isSafeInteger(storedSize) || storedSize < 0) {
          throw new Error(`Invalid UnixFS file size: ${stats.size.toString()}`);
        }

        if (decryptKey && storedSize > 0) {
          const encryptChunkSize = (3 << 20) + NonceBytes + TagBytes;
          const chunkCount = Math.ceil(storedSize / encryptChunkSize);
          fileSize = storedSize - chunkCount * (NonceBytes + TagBytes);
          if (fileSize < 0) {
            throw new Error("Invalid encrypted UnixFS file size");
          }
        } else {
          fileSize = storedSize;
        }
      }

      const fileInfo = {
        size: fileSize,
        hasHeader,
        headerSize: hasHeader ? 32 : 0,
      };

      // 创建并返回流对象
      return new SeekableFileStream({
        fileInfo,
        fs,
        cid: CID.parse(cid),
        decryptKey: decryptKey || "",
        encryptChunkSize: (3 << 20) + NonceBytes + TagBytes,
      });
    } catch (err) {
      console.warn("Failed to create seekable file stream:", err);
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * 解析路径获取CID
   */
  async resolvePath(rootCid: string, filePath: string): Promise<string | null> {
    try {
      const fs = unixfs(this.dcNodeClient);
      let currentCid = CID.parse(rootCid);
      // Normalize path: remove leading/trailing slashes, split by /
      const parts = filePath
        .replace(/^\/+|\/+$/g, "")
        .split("/")
        .filter((p) => p);

      for (const part of parts) {
        let found = false;
        const controller = new AbortController();
        let timeoutId = setTimeout(() => controller.abort(), 60000);
        const resetTimeout = () => {
          clearTimeout(timeoutId);
          timeoutId = setTimeout(() => controller.abort(), 60000);
        };
        try {
          // @ts-ignore
          for await (const entry of fs.ls(currentCid.toString(), {
            signal: controller.signal,
          })) {
            resetTimeout();
            if (entry.name === part) {
              currentCid = entry.cid;
              found = true;
              break;
            }
          }
        } finally {
          clearTimeout(timeoutId);
        }
        if (!found) return null;
      }
      return currentCid.toString();
    } catch (error) {
      console.warn("resolvePath error:", error);
      return null;
    }
  }

  /**
   * 从指定文件夹CID和路径创建可寻址文件流
   */
  async createSeekableFileStreamFromDir(
    rootCid: string,
    filePath: string,
    decryptKey: string,
  ): Promise<SeekableFileStream | null> {
    // 连接到节点
    const [multiAddrs, peers] = await this.dc?._connectToObjNodes(rootCid);
    if (!multiAddrs && peers) {
      // 有peers但是没有multiaddrs
      return null;
    }

    const fileCid = await this.resolvePath(rootCid, filePath);
    if (!fileCid) {
      return null;
    }

    return this.createSeekableFileStream(
      fileCid,
      decryptKey,
      cidNeedConnect.NOT_NEED,
      true,
    );
  }

  readUint64BE(buffer: Uint8Array, offset: number): number {
    if (offset < 0 || offset + 8 > buffer.length) {
      throw new RangeError("Uint64 数据长度不足");
    }
    // JavaScript中Number可以安全表示的最大整数是2^53-1
    const high =
      buffer[offset]! * 2 ** 24 +
      buffer[offset + 1]! * 2 ** 16 +
      buffer[offset + 2]! * 2 ** 8 +
      buffer[offset + 3]!;
    const low =
      buffer[offset + 4]! * 2 ** 24 +
      buffer[offset + 5]! * 2 ** 16 +
      buffer[offset + 6]! * 2 ** 8 +
      buffer[offset + 7]!;

    const value = high * 2 ** 32 + low;
    if (!Number.isSafeInteger(value)) {
      throw new RangeError("Uint64 超出 JavaScript 安全整数范围");
    }
    return value;
  }

  /**
   * 判断CID是文件还是目录
   * @param cid
   * @returns 'file' | 'directory' | 'unknown'
   */
  async isFileOrDir(cid: string): Promise<"file" | "directory" | "unknown"> {
    try {
      const fs = unixfs(this.dcNodeClient);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, 60000);
      let stats;
      try {
        // @ts-ignore
        stats = await fs.stat(cid, {
          signal: controller.signal,
          extended: true,
        });
      } finally {
        clearTimeout(timeoutId);
      }
      if (stats.type === "directory") {
        return "directory";
      } else if (stats.type === "file" || stats.type === "raw") {
        return "file";
      }
      return "unknown";
    } catch (error) {
      console.warn("isFileOrDir error:", error);
      return "unknown";
    }
  }

  /**
   * 从指定文件夹CID和路径获取文件内容或目录列表
   */
  async getFileFromDir(
    rootCid: string,
    filePath: string,
    decryptKey: string,
  ): Promise<
    | Uint8Array
    | Array<{
        Name: string;
        Type: number;
        Size: number;
        Hash: string;
        Path: string;
        Content?: Uint8Array;
      }>
    | null
  > {
    // 连接到节点
    const [multiAddrs, peers] = await this.dc?._connectToObjNodes(rootCid);
    if (!multiAddrs && peers) {
      // 有peers但是没有multiaddrs
      return null;
    }

    const fileCid = await this.resolvePath(rootCid, filePath);
    if (!fileCid) {
      return null;
    }

    // 判断是文件还是目录
    const type = await this.isFileOrDir(fileCid);
    if (type === "directory") {
      // 如果是目录，返回目录列表 (不递归，只返回当前目录下的一级内容)
      const [list, err] = await this.getFolderFileList(
        fileCid,
        cidNeedConnect.NOT_NEED,
        false,
      );
      if (err) {
        console.warn("getFileFromDir getFolderFileList error:", err);
        return null;
      }
      return list;
    }

    return this.getFileFromDc(fileCid, decryptKey, cidNeedConnect.NOT_NEED);
  }
}
