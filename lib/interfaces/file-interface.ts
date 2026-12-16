import { SeekableFileStream } from "../implements/file/seekableFileStream";

export interface PeerFileOptions {
  signal?: AbortSignal;
  forceReconnect?: boolean;
  /** 每次从网络取到一个完整块时触发，缓存命中不重复计数。 */
  onBlockReceived?: (blockCid: string) => void;
}

/**
 * 文件操作接口
 * 提供文件上传、下载、缓存等功能
 */
export interface IFileOperations {
  /**
   * 获取可寻址文件流
   * @param ipfsPath IPFS路径或CID
   * @param decryptKey 解密密钥,base32的symmetric key
   * @returns 可寻址文件流实例
   */
  getSeekableFileStream(
    ipfsPath: string,
    decryptKey: string,
  ): Promise<SeekableFileStream>;

  /**
   * 获取指定文件夹CID中指定路径的文件流
   * @param rootCid 根文件夹CID
   * @param filePath 文件相对路径
   * @param decryptKey 解密密钥
   * @returns 可寻址文件流实例
   */
  getSeekableFileStreamFromDir(
    rootCid: string,
    filePath: string,
    decryptKey: string,
  ): Promise<SeekableFileStream>;

  /**
   * 清理文件缓存
   * @param pathname 可选的特定路径，不提供则清除所有缓存
   */
  clearFileCache(pathname?: string): void;

  /**
   * 获取缓存统计信息
   * @returns 包含缓存总数和键列表的统计对象
   */
  getCacheStats(): [{ total: number; keys: string[] } | null, Error | null];

  /**
   * 获取文件内容
   * @param cid 文件的内容标识符
   * @param decryptKey 解密密钥
   * @returns 文件的字节数组，失败则返回undefined
   */
  getFile(
    cid: string,
    decryptKey: string,
  ): Promise<[Uint8Array | null, Error | null]>;

  /**
   * 获取文件内容
   * @param cid
   * @param decryptKey 解密密钥
   * @param peerAddr 对等节点地址
   * @returns 文件的字节数组，失败则返回undefined
   */
  getFileFromDcWithPeerAddr(
    cid: string,
    decryptKey: string,
    peerAddr: string,
    options?: PeerFileOptions,
  ): Promise<[Uint8Array | null, Error | null]>;
  /**
   * 获取指定文件夹CID中指定路径的文件内容或目录列表
   * @param rootCid 根文件夹CID
   * @param filePath 文件相对路径
   * @param decryptKey 解密密钥
   * @returns 文件的字节数组或目录列表，失败则返回undefined
   */
  getFileFromDir(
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
  >;

  /**
   * 创建文件可读流
   * @param cid 文件的内容标识符
   * @param decryptKey 解密密钥
   * @returns 可读流对象，失败则返回null
   */
  createFileStream(
    cid: string,
    decryptKey: string,
  ): Promise<ReadableStream<Uint8Array> | null>;

  /**
   * 添加文件到存储
   * @param file 要上传的文件对象
   * @param enkey 加密密钥
   * @param onUpdateTransmitSize 传输进度回调函数
   * @param vaccount 虚拟账户
   * @param signal 取消信号：调用方放弃这次上传时，用它收掉底层的上报流，
   *               否则超时的上传会一直占着 libp2p 的流槽位
   * @returns 添加结果
   */
  addFile(
    file: File,
    enkey: string,
    onUpdateTransmitSize: (status: number, size: number, error?: Error) => void,
    vaccount?: string,
    signal?: AbortSignal,
  ): Promise<[string | null, Error | null]>;

  /**
   * 添加文件夹
   */
   addFolder(
    files: FileList,
    enkey: string,
    onUpdateTransmitCount: (
      status: number,
      total: number,
      process: number,
    ) => void,
  ): Promise<[string | null, Error | null]> ;

  /**
   * 添加文件到本地存储
   * @param file 要上传的文件对象
   * @param enkey 加密密钥
   * @returns 添加结果
   */
  addFileInLocal(
    file: File,
    enkey: string,
  ): Promise<[string | null, Error | null]>;

  /**
   * 添加文件夹到本地存储
   * @param files 要上传的文件夹下的文件列表
   * @param enkey 加密密钥,base32的symmetric key
   * @returns 添加结果
   */
  addFolderInLocal(
    files: FileList,
    enkey: string,
  ): Promise<[string | null, Error | null]>;

  /**
   * 获取文件夹下的所有文件,包括内容（支持多级目录递归）
   * @param cid 根目录的CID
   * @param decryptKey 解密密钥
   * @param recursive 是否递归获取子目录，默认true
   * @returns 文件列表；Size 为 UnixFS 存储字节数（目录为0，加密文件包含分块开销）
   */
  getFolderFileListWithContent(
    cid: string,
    decryptKey: string,
    recursive?: boolean,
    peerAddr?: string,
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
  >;

  /**
   * 获取文件夹下的文件列表（支持多级目录递归）
   * @param cid 根目录的CID
   * @param flag 是否需要连接节点
   * @param recursive 是否递归获取子目录，默认true
   * @returns 文件列表；Size 为 UnixFS 存储字节数（目录为0，加密文件包含分块开销）
   */
  getFolderFileList(
    cid: string,
    flag?: number,
    recursive?: boolean,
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
  >;

  /**
   * 创建自定义文件列表
   * @param filesMap 文件列表，可以是Map或Record对象
   * @param rootFolderName 根文件夹名称
   * @returns 自定义文件列表对象
   */
  createCustomFileList(
    filesMap:
      | Map<string, string | Uint8Array | ArrayBuffer>
      | Record<string, string | Uint8Array | ArrayBuffer>,
    rootFolderName?: string,
  ): [FileList | null, Error | null];

  /**
   * 判断CID是文件还是目录
   * @param cid
   * @returns 'file' | 'directory' | 'unknown'
   */
  isFileOrDir(cid: string): Promise<"file" | "directory" | "unknown">;
}
