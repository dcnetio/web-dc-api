// modules/file-module.ts
// 文件功能模块

import type { IFileOperations, PeerFileOptions } from "../interfaces/file-interface";
import { DCContext } from "../../lib/interfaces/DCContext";
import { DCModule, CoreModuleName } from "../common/module-system";
import { FileManager } from "../implements/file/manager";
import { FileCacheManager } from "../implements/file/file-cache-manager";
import { SeekableFileStream } from "../implements/file/seekableFileStream";
import { createLogger } from "../util/logger";
import { registerServiceWorker } from "../common/service-worker";
import { cidNeedConnect } from "@/common/constants";
import { Multiaddr } from "@multiformats/multiaddr";
import { buildDirectoryCachePath } from "../implements/file/file-cache-key";

const logger = createLogger("FileModule");

/**
 * 文件模块
 * 提供文件上传、下载、缓存等功能
 */
export class FileModule implements DCModule, IFileOperations {
  readonly moduleName = CoreModuleName.FILE;
  private fileManager!: FileManager;
  private fileCacheManager!: FileCacheManager;
  private initialized: boolean = false;
  private swUrl: string;

  constructor(url: string) {
    this.swUrl = url;
  }

  /**
   * 初始化文件模块
   * @param context DC上下文
   * @returns 是否初始化成功
   */
  async initialize(context: DCContext): Promise<boolean> {
    try {
      this.fileManager = new FileManager(
        context.dcutil,
        context.connectedDc,
        context.dcChain,
        context.dcNodeClient,
        context,
      );

      this.fileCacheManager = new FileCacheManager();

      // 注册 Service Worker
      try {
        logger.info("Service Worker 已开始注册");
        const registration = await registerServiceWorker(
          this,
          this.swUrl || "",
        );
        if (registration) {
          logger.info("Service Worker 注册成功");
          context.swInited = true;
        } else {
          logger.warn("Service Worker 注册失败");
          context.swInited = false;
        }
      } catch (err) {
        logger.warn("Service Worker 注册失败:", err);
        context.swInited = false;
        // 服务工作者注册失败不阻断模块初始化
      }

      this.initialized = true;
      return true;
    } catch (error) {
      logger.error("文件模块初始化失败:", error);
      return false;
    }
  }

  /**
   * 关闭文件模块
   */
  async shutdown(): Promise<void> {
    // 清理所有缓存
    if (this.fileCacheManager) {
      this.clearFileCache();
      this.fileCacheManager.stopCacheCleanupTask();
    }
    this.initialized = false;
  }

  /**
   * 获取可寻址文件流
   */
  async getSeekableFileStream(
    ipfsPath: string,
    decryptKey: string,
  ): Promise<SeekableFileStream> {
    try {
      this.assertInitialized();
      // 先查看缓存
      const cachedStream = this.fileCacheManager.getCachedFileStream(
        ipfsPath,
        decryptKey,
      );
      if (cachedStream) {
        return cachedStream;
      }

      // 没有缓存，创建新的流
      const fileStream = await this.fileManager.createSeekableFileStream(
        ipfsPath,
        decryptKey,
      );
      if (!fileStream) {
        throw new Error(`获取文件流失败: ${ipfsPath}`);
      }

      // 将新创建的流保存到缓存
      this.fileCacheManager.cacheFileStream(ipfsPath, decryptKey, fileStream);

      return fileStream;
    } catch (error) {
      logger.error(`获取文件流失败: ${ipfsPath}`, error);
      throw new Error(
        `获取文件流失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 获取指定文件夹CID中指定路径的文件流
   */
  async getSeekableFileStreamFromDir(
    rootCid: string,
    filePath: string,
    decryptKey: string,
  ): Promise<SeekableFileStream> {
    try {
      this.assertInitialized();
      const normalizedPath = filePath.replace(/^\/+|\/+$/g, "");
      const cachePath = buildDirectoryCachePath(rootCid, normalizedPath);
      const cachedStream = this.fileCacheManager.getCachedFileStream(
        cachePath,
        decryptKey,
      );
      if (cachedStream) return cachedStream;

      const fileStream = await this.fileManager.createSeekableFileStreamFromDir(
        rootCid,
        normalizedPath,
        decryptKey,
      );
      if (!fileStream) {
        throw new Error(`获取文件流失败: ${rootCid}/${filePath}`);
      }

      this.fileCacheManager.cacheFileStream(
        cachePath,
        decryptKey,
        fileStream,
      );

      return fileStream;
    } catch (error) {
      logger.error(`获取文件流失败: ${rootCid}/${filePath}`, error);
      throw new Error(
        `获取文件流失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 清理文件缓存
   */
  clearFileCache(pathname?: string): void {
    try {
      this.assertInitialized();
      this.fileCacheManager.clearFileCache(pathname);
    } catch (error) {
      logger.error(`清理文件缓存失败`, error);
    }
  }

  /**
   * 获取缓存统计信息
   */
  getCacheStats(): [{ total: number; keys: string[] } | null, Error | null] {
    try {
      this.assertInitialized();
      const stats = this.fileCacheManager.getCacheStats();
      return [stats, null];
    } catch (error) {
      return [null, error as Error];
    }
  }

  /**
   * 获取文件内容
   */
  async getFile(
    cid: string,
    decryptKey: string,
  ): Promise<[Uint8Array | null, Error | null]> {
    try {
      this.assertInitialized();
      const fileContent = await this.fileManager.getFileFromDc(cid, decryptKey);
      return [fileContent, null];
    } catch (error) {
      logger.error(`获取文件失败: ${cid}`, error);
      throw [
        null,
        new Error(
          `获取文件失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ];
    }
  }

  /**
   * 获取文件内容
   * @param cid 文件CID
   * @param decryptKey 解密密钥
   * @returns 文件内容

   */
  async getFileFromDcWithPeerAddr(
    cid: string,
    decryptKey: string,
    peerAddr: string,
    options?: PeerFileOptions,
  ): Promise<[Uint8Array | null, Error | null]> {
    try {
      this.assertInitialized();
      return this.fileManager.getFileFromDcWithPeerAddr(
        cid,
        decryptKey,
        peerAddr,
        options,
      );
    } catch (error) {
      logger.error(`获取文件失败: ${cid}`, error);
      throw [null, error];
    }
  }

  /**
   * 创建文件流
   */
  async createFileStream(
    cid: string,
    decryptKey: string,
  ): Promise<ReadableStream<Uint8Array> | null> {
    try {
      this.assertInitialized();
      const fileStream = await this.fileManager.createSeekableFileStream(
        cid,
        decryptKey,
      );
      if (!fileStream) {
        return null;
      }
      return fileStream.createReadableStream();
    } catch (error) {
      logger.error(`创建文件流失败: ${cid}`, error);
      return null;
    }
  }

  /**
   * 添加文件
   */
  async addFile(
    file: File,
    enkey: string,
    onUpdateTransmitSize: (status: number, size: number, error?: Error) => void,
    vaccount?: string,
    signal?: AbortSignal,
  ): Promise<[string | null, Error | null]> {
    try {
      this.assertInitialized();
      if (!file) {
        throw new Error("文件不能为空");
      }
      const res = await this.fileManager.addFile(
        file,
        enkey,
        onUpdateTransmitSize,
        vaccount,
        signal,
      );
      return res;
    } catch (error) {
      logger.error(`添加文件失败: ${file?.name}`, error);
      return [
        null,
        new Error(
          `添加文件失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ];
    }
  }

  /**
   * 添加文件夹
   */
  async addFolder(
    files: FileList,
    enkey: string,
    onUpdateTransmitCount: (
      status: number,
      total: number,
      process: number,
    ) => void,
  ): Promise<[string | null, Error | null]> {
    try {
      this.assertInitialized();
      if (!files || files.length === 0) {
        throw new Error("文件夹不能为空");
      }
      const res = await this.fileManager.addFolder(
        files,
        enkey,
        onUpdateTransmitCount,
      );
      return res;
    } catch (error) {
      logger.error(`添加文件夹失败`, error);
      return [
        null,
        new Error(
          `添加文件夹失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ];
    }
  }

  /**
   * 添加文件到本地(不上传DC)
   */
  async addFileInLocal(
    file: File,
    enkey: string,
  ): Promise<[string | null, Error | null]> {
    try {
      if (!file) {
        throw new Error("文件不能为空");
      }
      const res = await this.fileManager.addFileInLocal(file, enkey);
      return res;
    } catch (error) {
      logger.error(`添加文件到本地失败: ${file?.name}`, error);
      return [
        null,
        new Error(
          `添加文件到本地失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ];
    }
  }

  /**
   * 添加文件夹到本地(不上传DC)
   */
  async addFolderInLocal(
    files: FileList,
    enkey: string,
  ): Promise<[string | null, Error | null]> {
    try {
      this.assertInitialized();
      if (!files || files.length === 0) {
        throw new Error("文件夹不能为空");
      }
      const res = await this.fileManager.addFolderInLocal(files, enkey);
      return res;
    } catch (error) {
      logger.error(`添加文件夹到本地失败`, error);
      return [
        null,
        new Error(
          `添加文件夹到本地失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ];
    }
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
    const [fileList, err] = await this.fileManager.getFolderFileListWithContent(
      cid,
      decryptKey,
      recursive,
      peerAddr,
    );
    return [fileList, err];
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
    const [fileList, err] = await this.fileManager.getFolderFileList(
      cid,
      flag,
      recursive,
    );
    return [fileList, err];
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
  ): [FileList | null, Error | null] {
    try {
      this.assertInitialized();
      // filesMap 判断：兼容 Map 和普通对象
      if (!filesMap) {
        return [null, new Error("文件夹不能为空")];
      }
      const isEmpty = filesMap instanceof Map
        ? filesMap.size === 0
        : Object.keys(filesMap).length === 0;
      if (isEmpty) {
        return [null, new Error("文件夹不能为空")];
      }
      const fileList = this.fileManager.createCustomFileList(
        filesMap,
        rootFolderName,
      );
      return [fileList, null];
    } catch (error) {
      logger.error("创建自定义文件列表失败:", error);
      return [null, new Error("文件模块未初始化")];
    }
  }

  /**
   * 判断CID是文件还是目录
   */
  async isFileOrDir(cid: string): Promise<"file" | "directory" | "unknown"> {
    try {
      this.assertInitialized();
      return await this.fileManager.isFileOrDir(cid);
    } catch (error) {
      logger.error(`判断CID类型失败: ${cid}`, error);
      return "unknown";
    }
  }

  /**
   * 断言模块已初始化
   */
  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error("文件模块未初始化");
    }
  }

  /**
   * 获取指定文件夹CID中指定路径的文件内容或目录列表
   */
  async getFileFromDir(
    rootCid: string,
    filePath: string,
    decryptKey: string,
  ): Promise<
    [
      (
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
      ),
      Error | null,
    ]
  > {
    try {
      this.assertInitialized();
      const result = await this.fileManager.getFileFromDir(
        rootCid,
        filePath,
        decryptKey,
      );
      return [result, null];
    } catch (error) {
      logger.error(`获取文件失败: ${rootCid}/${filePath}`, error);
      return [
        null,
        new Error(
          `获取文件失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ];
    }
  }
}
