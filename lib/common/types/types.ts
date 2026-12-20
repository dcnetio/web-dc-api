import { Multiaddr } from "@multiformats/multiaddr";
import { PublicKey } from "@libp2p/interface";
import type { Client } from "../dcapi";
import { Ed25519PubKey } from "../dc-key/ed25519";
export interface User {
  callMinusNumber: number; //调用手续费单位（与用户订阅的空间大小相关，空间越大这个值越小）
  commentFrozenStatus: number; //评论相关功能(包括keyvalue数据库、主题评论等功能)冻结状态
  commentReportAmount: number; //评论举报次数
  commentReportNumber: number; //下一次消除举报次数的区块高度
  dbConfigStr: string; //用户个体库配置信息，格式（threadid|sk|rk)加密后的值，（用户公钥加密后的字符串值，用户私钥可以解密）
  dbConfig: string; //dbConfig,私钥加密后的
  dbConfigRaw: Uint8Array; //dbConfig,私钥加密后的原始值
  dbUpdateNumber: number; //用户个体库信息更新区块高度
  encNftAccount: string; //用户绑定的账号加密后字符串（用户公钥加密后的值，用户私钥可以解密）
  expireNumber: number; //订阅过期区块高度
  loginNumber: number; //登录次数
  nftUpdateNumber: number; //用户nft账号更新区块高度
  offchainOptimes: number; //链下允许总调用次数,当前会一直累加
  offchainSpace: number; //链下允许总调用空间，当前会一直累加
  parentAccount: string; //父账号pubkey
  peers: Array<string>; //账号登录信息存储的节点ID列表
  purchaseNumber: number; //购买高度
  requestPeers: Array<string>; //允许上传文件的节点ID列表,如果不在列表中则无法上传文件,需要先发起绑定请求
  spamFrozenStatus: number; //垃圾信息相关功能冻结状态
  spamReportAmount: number; //垃圾信息举报次数
  spamReportNumber: number; //下一次消除垃圾信息举报次数的区块高度
  subscribePrice: string; //订阅价格
  subscribeSpace: number; //订阅空间大小，单位KB
  usedSpace: number; //已使用空间大小，单位KB
}

export interface DCConnectInfo {
  client?: Client | undefined;
  nodeAddr?: Multiaddr | undefined;
}

export interface SignHandler {
  sign(payload: Uint8Array): Uint8Array;
  getPublicKey(): Ed25519PubKey;
  getPubkeyRaw: () => Uint8Array;
  decrypt: (content: Uint8Array) => Promise<Uint8Array>;
}
// 类型定义
export interface FileTransmit {
  updateTransmitSize(status: string, size: number): void;
}

export interface APPInfo {
  appId: string;
  rtcAppId?: string;
  appName: string;
  appIcon?: string;
  appUrl?: string;
  appVersion?: string;
  themeColor?: string;
}

export type WalletLoginMethod = "wechat" | "phone" | "password";

/** 本次钱包登录的选项；省略时使用默认值，不继承上一次调用。 */
export interface WalletLoginOptions {
  /** 应用需要有效的 EVM 地址时，拒绝恢复缺少地址的旧会话。 */
  requireEvmAddress?: boolean;
  /** 微信和短信登录始终跳过快捷密码，密码登录默认开启。 */
  needQuickPassword?: boolean;
  /** 默认记住登录，与快捷密码独立。传 false 只保留当前页面会话。 */
  rememberLogin?: boolean;
  /** 默认优先解锁上次使用的密码账号，否则普通手机浏览器选 phone，其他环境选 wechat。 */
  loginMethod?: WalletLoginMethod;
}

export interface ThemeObj {
  theme: string;
  appId: string;
  rtcAppId?: string;
  blockheight: number;
  commentSpace: number;
  allowSpace: number;
  userPubkey: string;
  openFlag: number;
  signature: string;
  CCount: number;
  UpCount: number;
  DownCount: number;
  TCount: number;
  vaccount: string;
}

export interface ThemeAuthInfo {
  pubkey: string; // 用户公钥
  permission: number; // 权限
  remark: string; // 预留配置
  key?: string; // 预留配置，权限配置的唯一标识
}
export interface ThemeComment {
  theme: string;
  appId: string;
  rtcAppId?: string;
  themeAuthor: string;
  blockheight: number;
  userPubkey: string;
  commentCid: string;
  comment: string;
  commentSize: number;
  status: number;
  refercommentkey: string;
  CCount: number;
  UpCount: number;
  DownCount: number;
  TCount: number;
  type: number;
  signature: string;
  vaccount: string;
}

export interface AIServiceLimits {
  Tlim?: number; //总积分限制
  Dlim?: number; //日积分限制
  Wlim?: number; //周积分限制
  Mlim?: number; //月积分限制
  Ylim?: number; //年积分限制
}

/** 单个服务的使用统计（只读，来自服务端 usageServices 字段） */
export interface AIServiceUsage {
  used?: number; //总累计消耗积分
  dayused?: number; //当日消耗积分
  weekused?: number; //本周消耗积分
  monthused?: number; //本月消耗积分
  yearused?: number; //本年消耗积分
  tlim?: number; //总积分上限（全局桶用）
  dlim?: number; //日积分上限（全局桶用）
  wlim?: number; //周积分上限（全局桶用）
  mlim?: number; //月积分上限（全局桶用）
  ylim?: number; //年积分上限（全局桶用）
}

export interface AIProxyUsageResult {
  usageServices: Record<string, AIServiceUsage>;
  /** 按 all:No:Exp 或 personal:No:Exp 区分来源，内层与 usageServices 相同。 */
  usageByGrant?: Record<string, Record<string, AIServiceUsage>>;
  /** 按 No:Exp 统计，all 的 No 为 0。兼容旧节点仅提供 No。 */
  planUsage?: Record<string, AIServiceUsage>;
}

/** GetUserAIProxyAuth 返回值 */
export interface UserAIProxyAuthResult {
  authConfig: ProxyCallConfig[]; //订阅配置列表
  /** true 表示该用户继承 "all" 通配授权，节点按配置的额度上限计费 */
  isAllPermission?: boolean;
  /** @deprecated 服务端已不再返回使用统计，保留字段仅供向后兼容，值始终为 undefined */
  usageServices?: Record<string, AIServiceUsage>;
}

export interface ProxyCallConfig {
  No: number; //订阅序号,每次调用都必须在上次的基础上进行加1
  Tlim?: number; //总积分上限；0=不限
  Dlim?: number; //日积分上限；0=不限
  Wlim?: number; //周积分上限；0=不限
  Mlim?: number; //月积分上限；0=不限
  Ylim?: number; //年积分上限；0=不限
  Exp?: number; //过期区块高度
  Start?: number; //生效区块高度
  Remark?: string; //备注信息,业务方自定义
  /**存储服务的访问次数 dcnode 已改为平铺字段（Tlim/Dlim/Wlim/Mlim/Ylim），此字段不再被读取，仅保留用于兼容旧数据展示 */
  // services?: Record<string, AIServiceLimits>;
}

export interface UserProxyCallConfig {
  UserPubkey: string; //用户公钥
  permission: number; //权限
  authConfig: ProxyCallConfig; //授权配置
  commentKey?: string; //授权记录的key，格式为 blockheight/commentCid，可用于 GetThemeAuthList 分页查询
  /** @deprecated 服务端已不再返回使用统计，保留字段仅供向后兼容，值始终为 undefined */
  usageServices?: Record<string, AIServiceUsage>;
}

export interface AIProxyRealtimeConnectionPreset {
  protocol?: "WebSocket";
  url?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  protocols?: string[];
  // bearer 依赖 WebSocket 握手头时，在浏览器原生 WebSocket 环境中通常不可直接使用。
  // 如果选择 bearer，请优先确认服务端支持 query/token 方式，或通过 createWebSocket 注入自定义 socket factory。
  authMode?: "token" | "apikey" | "bearer" | "none";
  authQueryName?: string;
}

export interface AIProxyRealtimeResponsePreset {
  customResponse?: boolean;
  actualDataField?: string;
  defaultExpiresIn?: number;
  reconnectOnRefresh?: boolean;
  // Custom field name mappings for parsing main service response credentials (supports dotted paths)
  responseTokenField?: string;
  responseTempTokenField?: string;
  responseApiKeyField?: string;
  responseTempApiKeyField?: string;
  responseExpiresInField?: string;
  responseExpiresAtField?: string;
}

export interface AIProxyRealtimeCredentialExchangePreset {
  enabled?: boolean;
  mode?: "fallback" | "prefer" | "required";
  endpoint?: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body?: Record<string, unknown>;
  appId?: string;
  appKey?: string;
  appSecret?: string;
  appIdField?: string;
  appKeyField?: string;
  appSecretField?: string;
  appIdLocation?: "query" | "body" | "header";
  appKeyLocation?: "query" | "body" | "header";
  appSecretLocation?: "query" | "body" | "header";
  responseTokenField?: string;
  responseTempTokenField?: string;
  responseApiKeyField?: string;
  responseTempApiKeyField?: string;
  responseExpiresInField?: string;
  responseExpiresAtField?: string;
}

export interface AIProxyRealtimeConfig {
  enabled?: boolean;
  connection?: AIProxyRealtimeConnectionPreset;
  response?: AIProxyRealtimeResponsePreset;
  credentialExchange?: AIProxyRealtimeCredentialExchangePreset;
  extend?: Record<string, string>;
}

// 动态签名相关接口定义
export interface AIProxySignatureNodeInjectTimestamp {
  key: string;
  format:
    | "unix_s"
    | "unix_ms"
    | "unix"
    | "unix_us"
    | "unix_ns"
    | "iso8601"
    | "iso8601_nano"
    | "rfc3339"
    | "rfc1123"
    | "rfc822"
    | "datetime"
    | "compact"
    | "date"
    | string; // 时间戳格式
  offset?: number; // 时间戳偏移量（单位：秒）
}

export interface AIProxySignatureNodeInjectNonce {
  key: string;
  length: number;
}

export interface AIProxySignatureNodeInject {
  timestamp?: AIProxySignatureNodeInjectTimestamp;
  nonce?: AIProxySignatureNodeInjectNonce;
}

export interface AIProxySignatureIncludes {
  useBody?: boolean; // 是否包含请求体参数
  useQuery?: boolean; // 是否包含URL查询参数
  headers?: string[]; // 需要包含的特定Header列表
  nodeInject?: AIProxySignatureNodeInject; // 节点自动注入的动态字段
  fixedParams?: Record<string, string>; // 固定参与签名的参数
}

export interface AIProxySignatureAssembler {
  sort: "ascii_key_asc" | "ascii_key_desc" | "none"; // 参数排序方式
  format:
    | "url_query"
    | "json"
    | "json_pretty"
    | "kv_concat"
    | "kv_lines"
    | "xml"
    | "custom_delimiter"
    | "pattern"; // 参数拼装格式
  encoding?: "query_escape_plus" | "percent_encode" | "rfc3986" | "raw"; // 参数编码策略
  delimiter?: string; // 项与项的分隔符，用于 custom_delimiter 模式
  kvDelimiter?: string; // 键值的分隔符，用于 custom_delimiter 模式
  pattern?: string; // 拼接模板，用于 pattern 模式 (如 "{appId}{secret}{timestamp}")
}

export interface AIProxySignatureSecretUsage {
  type:
    | "hmac_key"
    | "append_to_string"
    | "prepend_to_string"
    | "pattern_inject"
    | "none"; // 秘钥使用方式
  keyName?: string; // 用于拼接模式下的Key名称
}

export interface AIProxySignatureOutput {
  target: "header" | "query" | "body"; // 签名输出位置
  key: string; // 输出字段名, 如 "Authorization", "X-Sign"
  prefix?: string; // 前缀, 如 "Signature ", "Bearer "
  encoding: "hex" | "hex_with_0x" | "base64" | "base64url"; // 签名编码方式
}

export interface AIProxySignatureConfig {
  template?: "tencent_tc3" | "aliyun" | "aliyun_concat" | string; // 云厂商签名模板
  algorithm: "HMAC-SHA256" | "HMAC-SHA1" | "MD5" | "RSA-SHA256" | "SHA256"; // 签名算法
  includes?: AIProxySignatureIncludes; // 参与签名的参数收集规则
  assembler?: AIProxySignatureAssembler; // 参数装配与排序规则
  secretUsage?: AIProxySignatureSecretUsage; // 秘钥使用方式
  output?: AIProxySignatureOutput; // 签名输出配置
}

export enum AIModelType {
  ModelType_AI = 0, // AI模型
  ModelType_MCPServer = 1, // MCP服务
  ModelType_SubTheme = 2, // 子主题
}

/**
 * 动态计费规则配置，序列化为 JSON 字符串后存入 AIProxyConfig.costRule。
 */
export interface CostRuleConfig {
  type?: "lookup" | "linear" | "lookup_x_linear";
  field?: string; // 主字段路径（"." 分隔多级）；后计费时从响应体取（除非配置了 responseField）
  durationField?: string; // lookup_x_linear：时长字段路径，单位秒
  table?: Record<string, number>; // lookup / lookup_x_linear：字段值 → 积分(每秒单价) 映射
  defaultCost?: number; // 查表未命中时兜底积分/单价
  rate?: number; // linear：每单位对应积分数
  min?: number; // 结果最小积分（0 不限）
  max?: number; // 结果最大积分（0 不限）
  postPaid?: boolean; // true 从最终成功响应取用量，false 从请求参数计价。是否后台查询由 taskPoll 决定
  responseField?: string; // 后计费模式下响应体中的计费字段路径；为空则复用 field
  minBalance?: number; // 动态用量至少预留 1 启点
  // 节点在后台核实任务结果，固定价和 Token 计价也可单独使用轮询选项。
  taskPoll?: boolean;
  taskIDField?: string; // 提交响应路径，留空沿用服务 taskIdField，再回退 output.task_id
  taskPollURL?: string; // 可信的供应商查询 URL，在路径、查询参数或 POST JSON 中使用 {task_id}
  taskPollMethod?: "GET" | "POST";
  taskPollBody?: string; // POST JSON 模板，字符串值 "{task_id}" 将替换为实际任务号
  taskPollAuth?: "auto" | "header" | "bearer" | "none";
  taskPollIDField?: string; // 指定后要求查询响应返回匹配的任务号
  taskStatusField?: string; // 查询响应中的状态字段路径
  taskSuccessValue?: string; // 默认 SUCCEEDED，状态值忽略大小写
  taskFailValues?: string[]; // 附加的终止失败状态，不要包含运行中状态
  taskResultField?: string; // 可选，确认成功时还要求此路径有结果
  taskPollIntervalSec?: number; // 默认 30 秒
  taskMaxPollMins?: number; // 首轮查询时长，超时后节点继续后台核查
}

export interface AIProxyConfig {
  service: string; // 服务名称
  isAIModel: AIModelType; // 0: AI模型 1: MCPServer 2: subtopic
  apiType: number; // 当type 为0时起作用,表示模型的接口类型,如0:anthropic,1:openai 2:ollama 3:googleai 4:azureopenai 8:dashscope 9:dashscope_media
  authorization: string;
  endpoint: string;
  organization: string; // 组织名称或ID
  apiVersion: string; // api版本号
  modelConfig: ModelConfig; // 模型配置
  remark: string;
  inputRequirements?: any[]; // 输入侧上传文件要求约束等
  mediaInput?: AIProxyMediaInputPolicy; // 媒体输入传输/数量/压缩策略，子主题调用继承父服务配置
  dataFormat?: string; // 模型数据格式的key
  reqMethod?: string;
  isAsync?: boolean;
  pollServiceName?: string; // 应用查询服务名。@dcnode/result 读取节点原订单，节点查询供应商使用 costRule.taskPollURL
  taskIdField?: string;
  cost?: number; // 每次调用从全局积分桶扣减的积分数，0或未配置时默认为1
  costRule?: string; // JSON.stringify(CostRuleConfig)。固定价和 Token 计价也可在此配置 taskPoll
  // 请求 path 精确命中时，整体替换服务级价格和查询规则。
  pathCosts?: Record<string, {
    cost?: number;
    costRule?: string;
    inputTokenRate?: number;
    outputTokenRate?: number;
  }>;
  inputTokenRate?: number; // 按Token计费：每1000个输入Token消耗的积分数（配置后覆盖cost/costRule）
  outputTokenRate?: number; // 按Token计费：每1000个输出Token消耗的积分数（配置后覆盖cost/costRule）
  realtime?: AIProxyRealtimeConfig; // 实时调用扩展配置
  signature?: AIProxySignatureConfig; // 签名规则配置
  extraHeaders?: Record<string, string>; // 每次转发请求时附加的静态 HTTP 请求头，如 x-acs-version、x-custom-token 等
  disableAllAccess?: boolean; // 为true时，禁止通过"all"通配权限访问此服务，仅允许被单独授权的用户访问
  blockheight?: number; // 可以不设置,由sdk自动设置
  timestamp?: number; // 设置时间戳,DC节点自动设置
  userPubkey?: string; // 设置配置用户公钥,DC节点自动设置
}

// 函数定义结构
export interface FunctionDef {
  name: string; // 函数名称
  description: string; // 函数描述
  parameters?: any; // 可选参数，可以为任意类型
}

// 工具定义结构
export interface ToolDefinition {
  type: string; // 工具类型
  function?: FunctionDef; // 可选的函数定义
}

// 模型配置结构
export interface ModelConfig {
  model: string; // 模型名称
  temperature: number; // 温度参数
  maxTokens: number; // 最大 token 数量
  topP: number; // Top-P 采样参数
  topK: number; // Top-K 采样参数
  stopSequences: string[]; // 停止序列数组
  systemPrompt: string; // 系统提示
  stream: boolean; // 是否启用流模式
  tools?: ToolDefinition[]; // 可选的工具定义数组
}

export interface Account {
  loginRemembered?: boolean;
  /** 钱包最终完成的登录方式，旧版钱包或旧会话可能没有此字段。 */
  loginMethod?: WalletLoginMethod;
  nftAccount: string; // NFT账号
  appAccount: Uint8Array; // 应用专用账号公钥
  account: string; // 存储账号公钥,appAccount的base32编码字符串
  ethAccount: string; // 以太坊兼容链上账号
  chainId?: string; // 区块链ID
  chainName?: string; // 区块链名称
  accountInfo?: AccountInfo;
}

// modelConfig := ModelConfig{
// 		Model:         "tngtech/deepseek-r1t-chimera:free",
// 		Temperature:   0.7,
// 		MaxTokens:     10000,
// 		TopP:          0.9,
// 		TopK:          40,
// 		StopSequences: []string{},
// 		SystemPrompt:  "你是一个软件开发专家.",
// 		Stream:        true,
// 	}

// 定义AI流式响应状态枚举
export enum AIStreamResponseFlag {
  /** 流式响应进行中 */
  STREAMING = 0,
  /** 推理信息流式响应进行中 */
  STREAMING_REASON = 1,
  /** 权限不足 */
  PERMISSION_DENIED = 2,
  /** 获取失败 */
  FETCH_FAILED = 3,
  /** 关闭连接 */
  CONNECTION_CLOSED = 4,
  /** Token数超限，需要继续请求 */
  TOKEN_LIMIT_EXCEEDED = 5,
  TOOLCALL = 6,
  // 外部退出
  EXTERNAL_EXIT = 7,
  /** 卡住了 */
  STREAM_HANG = 88,
  /** 其他错误 */
  OTHER_ERROR = 99,
}

// 调用AIProxy的流式回调函数
// flag: 0表示开始接收数据, 1:权限不足 2:获取失败 3:关闭连接 4: 其他错误
// content: 接收到的数据
export type OnStreamResponseType = (
  flag: AIStreamResponseFlag,
  content: string,
  err: string,
) => void;

export interface AIProxyCallContext {
  signal?: AbortSignal;
  /** Idle time between streamed response frames; defaults to 60 seconds. */
  streamIdleTimeoutMs?: number;
}

export enum NFTBindStatus {
  Success = 0,
  UserBinded = 1, // 用户已绑定其他nft账号
  NftAccountBinded = 2, // nft账号已经被其他用户绑定
  NoBcAccount = 3, // 区块链账号不存在
  DcPeerNotConnected = 4, // 还没有建立到存储节点的连接
  EncryptError = 5, // 加密数据过程出错
  BlockchainError = 6, // 区块链相关错误
  SignError = 7, // 签名错误
  SpaceExpired = 8, // 用户有效期已过
  NoLeftSpace = 9, // 空间不足
  NetworkErr = 10, // 网络错误
  Error = 99, // 其他异常
}

export enum UploadStatus {
  OK = 0,
  ENCRYPTING = 1, // 加密中
  UPLOADING = 2, // 上传中
  ERROR = 3,
  ABNORMAL = 4,
  PULLERROR = 5,
  FILESIZEERROR = 6, // 文件大小错误
  FILECOUNTERROR = 7, // 文件总数错误
  NOSPACE = 8, // 存储空间不足
}

export enum PeerStatus {
  PeerStatusOffline = 1,
  PeerStatusJoining = 2, //Joining the network
  PeerStatusOnline = 3,
  PeerStatusStaked = 4,
  PeerStatusErr = 5,
  PeerStatusClose = 6,
  PeerStatusDiscard = 7,
}

export type SignReqMessageData = {
  appUrl: string;
  ethAccount: string;
  messageType?: string; // 'string',//string,hex,base64,eip712
  message: string;
};

export type SignReqMessage = {
  type: string;
  origin: string;
  data: SignReqMessageData;
};

export type SignResponseMessage = {
  success: boolean;
  signature: string;
};

export type RawDigestSignReqMessage = {
  type: string;
  origin: string;
  data: {
    appUrl: string;
    ethAccount: string;
    digest: string;
  };
};

type EIP712SignReqMessageData = {
  appUrl: string;
  ethAccount: string;
  domain: any;
  types: any;
  primaryType: string;
  message: any;
};

export type EIP712SignReqMessage = {
  type: string;
  origin: string;
  data: EIP712SignReqMessageData;
};

export type SendMessage<T> = {
  type: string;
  data?: T;
};

export type ResponseMessage<T> = {
  type: string;
  data: T;
};

export interface IAICallConfig {
  appId: string;
  rtcAppId?: string;
  themeAuthor: string;
  theme: string;
  service: string;
  headers?: Record<string, string>;
  path?: string;
  model?: string;
}

export type AIProxyRealtimeAudioWriteData =
  | string
  | Blob
  | ArrayBuffer
  | ArrayBufferView
  | Record<string, unknown>;

export interface AIProxyRealtimeAudioAuthInfo {
  websocketUrl?: string;
  url?: string;
  endpoint?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  protocols?: string[];
  token?: string;
  tempToken?: string;
  apiKey?: string;
  tempApiKey?: string;
  // bearer 表示凭据语义在 Authorization 头中；在浏览器原生 WebSocket 环境下通常不能直接依赖该头发起握手。
  // 若 authMode=bearer，通常需要 createWebSocket 提供自定义运行时，或改由服务端支持 query/token 透传。
  authMode?: "token" | "apikey" | "bearer" | "none";
  authQueryName?: string;
  expiresAt?: number | string;
  expiresIn?: number;
  reconnectOnRefresh?: boolean;
  metadata?: Record<string, unknown>;
}

export interface AIProxyRealtimeSocketMessageEvent {
  data: string | ArrayBuffer | Blob;
  type?: string;
  [key: string]: unknown;
}

export interface AIProxyRealtimeSocketCloseEvent {
  code?: number;
  reason?: string;
  wasClean?: boolean;
  type?: string;
  [key: string]: unknown;
}

export interface AIProxyRealtimeSocketErrorEvent {
  error?: unknown;
  message?: string;
  type?: string;
  [key: string]: unknown;
}

export interface AIProxyRealtimeAudioSocketLike {
  readonly readyState: number;
  binaryType?: BinaryType | string;
  onmessage:
    | ((event: MessageEvent | AIProxyRealtimeSocketMessageEvent) => void)
    | null;
  onclose:
    | ((event: CloseEvent | AIProxyRealtimeSocketCloseEvent) => void)
    | null;
  onerror:
    | ((event: Event | Error | AIProxyRealtimeSocketErrorEvent) => void)
    | null;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  send(data: string | Blob | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface AIProxyRealtimeAudioSocketFactoryOptions {
  url: string;
  protocols: string[];
  // 仅在自定义 socket factory 可消费时有效；浏览器原生 WebSocket 构造函数不会直接接受这些 headers。
  headers: Record<string, string>;
  authInfo: AIProxyRealtimeAudioAuthInfo;
}

export interface IAIProxyRealtimeAudioSession {
  readonly authInfo: AIProxyRealtimeAudioAuthInfo | null;
  readonly isConnected: boolean;
  readonly readyState: number;

  connect(): Promise<void>;
  write(data: AIProxyRealtimeAudioWriteData): Promise<void>;
  refreshAuth(forceRefresh?: boolean): Promise<AIProxyRealtimeAudioAuthInfo>;
  close(code?: number, reason?: string): void;
}

export interface AIProxyRealtimeAudioSessionOptions {
  context?: { signal?: AbortSignal };
  initRequestBody: string | Record<string, unknown>;
  // 当 realtimeConfig.connection.authMode 为 bearer 时，浏览器原生 WebSocket 通常无法直接发送 Authorization 头。
  // 这类场景应优先使用 query/token 模式，或通过 createWebSocket 接入支持自定义请求头的运行时实现。
  realtimeConfig?: AIProxyRealtimeConfig;
  forceRefresh?: boolean;
  appId?: string;
  themeAuthor?: string;
  configTheme?: string;
  serviceName?: string;
  headers?: Record<string, string>;
  path?: string;
  model?: string;
  autoReconnect?: boolean;
  reconnectDelayMs?: number;
  connectTimeoutMs?: number;
  refreshBeforeMs?: number;
  reconnectOnAuthRefresh?: boolean;
  resolveAuthInfo?: (payload: string) => AIProxyRealtimeAudioAuthInfo;
  // 如果需要在浏览器外或特殊运行时里透传 Authorization 等握手头，可使用自定义 socket factory。
  createWebSocket?: (
    options: AIProxyRealtimeAudioSocketFactoryOptions,
  ) => AIProxyRealtimeAudioSocketLike;
  onConnected?: (
    session: IAIProxyRealtimeAudioSession,
    authInfo: AIProxyRealtimeAudioAuthInfo,
  ) => void;
  onAuthRefreshed?: (authInfo: AIProxyRealtimeAudioAuthInfo) => void;
  onMessage?: (
    data: string | ArrayBuffer | Blob,
    event: MessageEvent | AIProxyRealtimeSocketMessageEvent,
  ) => void;
  onJsonMessage?: (
    data: unknown,
    event: MessageEvent | AIProxyRealtimeSocketMessageEvent,
  ) => void;
  onError?: (error: Error | Event | AIProxyRealtimeSocketErrorEvent) => void;
  onClose?: (event: CloseEvent | AIProxyRealtimeSocketCloseEvent) => void;
}

export interface AIProxyAliyunRealtimeAudioSessionOptions extends Omit<
  AIProxyRealtimeAudioSessionOptions,
  "realtimeConfig"
> {
  // 阿里云 DashScope 实时接口的 WebSocket 基地址，默认会拼成 /api-ws/v1/inference 并附带 model query。
  websocketBaseUrl?: string;
  // 阿里云默认按 query 透传 api_key；只有在服务端或自定义 socket factory 明确支持时才建议改成其它模式。
  authQueryName?: string;
  // 自定义返回中真实下游数据挂载字段，默认 providerData。
  actualDataField?: string;
  // 鉴权返回未显式给出 expiresIn 时的默认秒数，默认 600。
  defaultExpiresIn?: number;
}

export type AIProxyRealtimeVoiceRuntime =
  | "auto"
  | "browser"
  | "wechat-browser"
  | "mini-program"
  | "custom";

export interface AIProxyRealtimeVoiceInputFrame {
  data: ArrayBuffer | ArrayBufferView | Blob;
  format?: "pcm16" | "pcm-f32" | string;
  sampleRate?: number;
  channels?: number;
  mimeType?: string;
  sequence?: number;
  timestamp?: number;
  metadata?: Record<string, unknown>;
}

export interface AIProxyRealtimeVoiceOutputFrame {
  data: string | ArrayBuffer | ArrayBufferView | Blob;
  format?: "pcm16" | "pcm-f32" | string;
  sampleRate?: number;
  channels?: number;
  mimeType?: string;
  sequence?: number;
  timestamp?: number;
  metadata?: Record<string, unknown>;
}

export interface AIProxyRealtimeVoiceStopOptions {
  commit?: boolean;
  requestResponse?: boolean;
  finishSession?: boolean;
}

export type AIProxyRealtimeVoiceInputMode = "manual" | "auto-vad";

export interface AIProxyRealtimeVoiceProtocolContext {
  runtime: Exclude<AIProxyRealtimeVoiceRuntime, "auto">;
  transport: IAIProxyRealtimeAudioSession;
  authInfo: AIProxyRealtimeAudioAuthInfo | null;
}

export interface AIProxyRealtimeVoiceInputContext {
  runtime: Exclude<AIProxyRealtimeVoiceRuntime, "auto">;
  signal?: AbortSignal;
  emitFrame: (frame: AIProxyRealtimeVoiceInputFrame) => void | Promise<void>;
  emitError: (error: Error) => void;
}

export interface IAIProxyRealtimeVoiceInputAdapter {
  start(context: AIProxyRealtimeVoiceInputContext): Promise<void> | void;
  stop(): Promise<void> | void;
  pause?(): Promise<void> | void;
  resume?(): Promise<void> | void;
}

export interface IAIProxyRealtimeVoiceOutputAdapter {
  start?(): Promise<void> | void;
  play(frame: AIProxyRealtimeVoiceOutputFrame): Promise<void> | void;
  stop(): Promise<void> | void;
  clear?(): Promise<void> | void;
}

export interface AIProxyRealtimeVoiceProtocolAdapter {
  buildConnectMessages?: (
    context: AIProxyRealtimeVoiceProtocolContext,
  ) =>
    | AIProxyRealtimeAudioWriteData
    | AIProxyRealtimeAudioWriteData[]
    | Promise<
        AIProxyRealtimeAudioWriteData | AIProxyRealtimeAudioWriteData[] | null
      >
    | null;
  buildAudioInputMessages: (
    frame: AIProxyRealtimeVoiceInputFrame,
    context: AIProxyRealtimeVoiceProtocolContext,
  ) =>
    | AIProxyRealtimeAudioWriteData
    | AIProxyRealtimeAudioWriteData[]
    | Promise<
        AIProxyRealtimeAudioWriteData | AIProxyRealtimeAudioWriteData[] | null
      >
    | null;
  buildTextInputMessages?: (
    text: string,
    context: AIProxyRealtimeVoiceProtocolContext,
    params?: AIProxyRealtimeVoiceTextInputOptions,
  ) =>
    | AIProxyRealtimeAudioWriteData
    | AIProxyRealtimeAudioWriteData[]
    | Promise<
        AIProxyRealtimeAudioWriteData | AIProxyRealtimeAudioWriteData[] | null
      >
    | null;
  buildCommitMessages?: (
    context: AIProxyRealtimeVoiceProtocolContext,
  ) =>
    | AIProxyRealtimeAudioWriteData
    | AIProxyRealtimeAudioWriteData[]
    | Promise<
        AIProxyRealtimeAudioWriteData | AIProxyRealtimeAudioWriteData[] | null
      >
    | null;
  buildResponseCreateMessages?: (
    context: AIProxyRealtimeVoiceProtocolContext,
  ) =>
    | AIProxyRealtimeAudioWriteData
    | AIProxyRealtimeAudioWriteData[]
    | Promise<
        AIProxyRealtimeAudioWriteData | AIProxyRealtimeAudioWriteData[] | null
      >
    | null;
  buildFinishMessages?: (
    context: AIProxyRealtimeVoiceProtocolContext,
  ) =>
    | AIProxyRealtimeAudioWriteData
    | AIProxyRealtimeAudioWriteData[]
    | Promise<
        AIProxyRealtimeAudioWriteData | AIProxyRealtimeAudioWriteData[] | null
      >
    | null;
  extractOutputFrames?: (
    message: unknown,
    rawData: string | ArrayBuffer | Blob,
    context: AIProxyRealtimeVoiceProtocolContext,
  ) =>
    | AIProxyRealtimeVoiceOutputFrame
    | AIProxyRealtimeVoiceOutputFrame[]
    | Promise<
        | AIProxyRealtimeVoiceOutputFrame
        | AIProxyRealtimeVoiceOutputFrame[]
        | null
      >
    | null;
}

export interface AIProxyRealtimeVoiceBrowserAdapterOptions {
  sampleRate?: number;
  channelCount?: number;
  bufferSize?: number;
  noiseGateThreshold?: number;
  emitSilenceOnNoiseGate?: boolean;
  audioConstraints?: MediaTrackConstraints;
}

export interface AIProxyRealtimeVoiceAliyunProtocolOptions {
  session?: Record<string, unknown>;
  response?: Record<string, unknown>;
  inputAudioFormat?: string;
  outputAudioFormat?: string;
  autoCommitOnStop?: boolean;
  autoCreateResponseOnStop?: boolean;
  model?: string;
  modalities?: ("text" | "audio")[];
}

export interface AIProxyWechatMiniProgramSocketTaskLike {
  send(options: { data: string | ArrayBuffer }): void;
  close(options?: { code?: number; reason?: string }): void;
  onOpen(callback: (event: unknown) => void): void;
  onMessage(callback: (event: { data: string | ArrayBuffer }) => void): void;
  onError(callback: (event: unknown) => void): void;
  onClose(callback: (event: { code?: number; reason?: string }) => void): void;
}

export interface AIProxyWechatMiniProgramRecorderLike {
  start(options?: Record<string, unknown>): void;
  stop(): void;
  pause?(): void;
  resume?(): void;
  onFrameRecorded?(
    callback: (event: {
      frameBuffer: ArrayBuffer;
      isLastFrame?: boolean;
    }) => void,
  ): void;
  onError(callback: (event: unknown) => void): void;
}

export interface AIProxyWechatMiniProgramInnerAudioContextLike {
  autoplay: boolean;
  src: string;
  play(): void;
  stop(): void;
  destroy?(): void;
  onEnded?(callback: () => void): void;
  onError?(callback: (event: unknown) => void): void;
}

export interface AIProxyWechatMiniProgramAPI {
  connectSocket(options: {
    url: string;
    protocols?: string[];
    header?: Record<string, string>;
  }): AIProxyWechatMiniProgramSocketTaskLike;
  getRecorderManager?(): AIProxyWechatMiniProgramRecorderLike;
  createInnerAudioContext?(): AIProxyWechatMiniProgramInnerAudioContextLike;
}

export interface AIProxyRealtimeVoiceMiniProgramOptions {
  wx?: AIProxyWechatMiniProgramAPI;
  recorderOptions?: Record<string, unknown>;
}

export interface AIProxyRealtimeVoiceImageInput {
  type?: "url" | "base64";
  value?: string;
  url?: string;
  data?: string;
  mediaType?: string;
  name?: string;
  [key: string]: unknown;
}

export interface AIProxyRealtimeVoiceTextInputOptions {
  type?: "prompt" | "transcript";
  images?: Array<string | AIProxyRealtimeVoiceImageInput>;
  input?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
}

export type AIProxyRealtimeVoiceImagePromptOptions = Omit<
  AIProxyRealtimeVoiceTextInputOptions,
  "images"
>;

export interface IAIProxyRealtimeVoiceSession {
  readonly transport: IAIProxyRealtimeAudioSession | null;
  readonly runtime: Exclude<AIProxyRealtimeVoiceRuntime, "auto">;
  readonly isCapturing: boolean;
  connect(): Promise<void>;
  startVoiceInput(): Promise<void>;
  pauseVoiceInput(): Promise<void>;
  resumeVoiceInput(): Promise<void>;
  stopVoiceInput(options?: AIProxyRealtimeVoiceStopOptions): Promise<void>;
  clearOutput(): Promise<void>;
  sendText(
    text: string,
    options?: AIProxyRealtimeVoiceTextInputOptions,
  ): Promise<void>;
  sendImagePrompt(
    text: string,
    image: string | AIProxyRealtimeVoiceImageInput,
    options?: AIProxyRealtimeVoiceImagePromptOptions,
  ): Promise<void>;
  sendEvent(data: AIProxyRealtimeAudioWriteData): Promise<void>;
  commitInput(): Promise<void>;
  requestResponse(): Promise<void>;
  finishSession(): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
}

export interface AIProxyRealtimeVoiceSessionOptions extends AIProxyRealtimeAudioSessionOptions {
  runtime?: AIProxyRealtimeVoiceRuntime;
  protocolAdapter: AIProxyRealtimeVoiceProtocolAdapter;
  inputAdapter?: IAIProxyRealtimeVoiceInputAdapter;
  outputAdapter?: IAIProxyRealtimeVoiceOutputAdapter;
  browserAdapterOptions?: AIProxyRealtimeVoiceBrowserAdapterOptions;
  miniProgramOptions?: AIProxyRealtimeVoiceMiniProgramOptions;
  autoStartInput?: boolean;
  autoPlayOutput?: boolean;
  /**
   * 输入模式：
   * - manual: 持续收音，但不自动触发模型回复，需要业务侧手动调用 commitInput + requestResponse
   * - auto-vad: 使用语音断句自动触发模型回复（默认）
   */
  inputMode?: AIProxyRealtimeVoiceInputMode;
  stopVoiceInputOptions?: AIProxyRealtimeVoiceStopOptions;
  onModelEvent?: (message: unknown) => void;
  onVoiceInputFrame?: (frame: AIProxyRealtimeVoiceInputFrame) => void;
  onVoiceOutputFrame?: (frame: AIProxyRealtimeVoiceOutputFrame) => void;
  onVoiceError?: (error: Error) => void;
}

export interface AIProxyAliyunRealtimeVoiceSessionOptions
  extends
    Omit<
      AIProxyRealtimeVoiceSessionOptions,
      "realtimeConfig" | "protocolAdapter"
    >,
    AIProxyAliyunRealtimeAudioSessionOptions {
  aliyunProtocolOptions?: AIProxyRealtimeVoiceAliyunProtocolOptions;
}

export interface AIMessageMediaSource {
  url?: string;
  type?: string;
  name?: string;
  mediaType?: string;
  data?: string;
}

export interface AIMessageContent {
  type: string;
  text?: string;
  source?: AIMessageMediaSource;
}

export interface AIChatMessage {
  role: string;
  content: AIMessageContent[];
}

export interface AIChatMessageRequest {
  chatMessages: AIChatMessage[];
}

export type AIProxyMediaProtocol = "dashscope_media";

export type AIProxyMediaRequestAdapter = "dashscope_messages_media";

export type AIProxyMediaInputSource = string | Blob;

export interface AIProxyMediaInput {
  prompt: string;
  images: AIProxyMediaInputSource[];
}

export interface AIProxyMediaInputPolicy {
  /** Explicit request-body adapter; apiType alone does not determine the provider JSON schema. */
  requestAdapter?: AIProxyMediaRequestAdapter;
  /** Maximum number of images accepted by the configured service. */
  maxImages?: number;
  /** Provider-supported image transport. Defaults to remote HTTPS URLs. */
  transport?: "https_url" | "data_uri" | "either";
  /** Convert browser-local blob URLs and Blob objects to a remote-safe data URI. */
  normalizeLocalImages?: boolean;
  /** Longest edge used when normalizing browser-local images. */
  maxImageDimension?: number;
  /** JPEG quality used when normalizing browser-local images. */
  imageQuality?: number;
  /** Whether ordinary HTTP(S) image URLs may be sent to the provider. */
  allowRemoteUrls?: boolean;
  /** Whether data URIs may be sent to the provider. */
  allowDataUris?: boolean;
}

export type AIProxyMediaCallOptions = (
  | { input: AIProxyMediaInput; existingTaskId?: string }
  | { input?: AIProxyMediaInput; existingTaskId: string }
) & {
  protocol: AIProxyMediaProtocol;
  requestAdapter: AIProxyMediaRequestAdapter;
  inputPolicy?: AIProxyMediaInputPolicy;
  parameters?: Record<string, unknown>;
  appId?: string;
  themeAuthor?: string;
  configTheme?: string;
  serviceName?: string;
  headers?: Record<string, string>;
  path?: string;
  model?: string;
  isAsync?: boolean;
  pollServiceName?: string;
  pollHeaders?: Record<string, string>;
  pollPath?: string;
  pollModel?: string;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  taskIdField?: string;
  expectedMediaType?: "image" | "video" | "audio" | "doc";
  buildPollReqBody?: (taskId: string) => string;
  buildPollPath?: (taskId: string) => string;
  onTaskSubmitted?: (taskId: string, initialResult: unknown) => void;
  onPollTick?: (pollResult: unknown) => void;
};

export interface IAppInfo {
  appId: string;
  rtcAppId?: string;
  domain: string;
  owner: string;
  rewarder: string;
  fid: string;
}

export type AccountInfo = {
  url?: string;
  name: string;
  nftAccount: string;
  account: string;
  credentialId: string;
  iv: Uint8Array;
  mnemonic: ArrayBuffer;
  timeStamp: number;
  type: string;
};

export interface GetUserAIProxyAuthParams {
  theme: string; // 状态汇聚对象CID
  appId: string;
  rtcAppId?: string; // 应用标志
  themeAuthor: string; // 发布状态汇聚对象的的pubkey
  UserPubkey: string; // 申请访问配置的用户pubkey
  vaccount?: string | null; // 虚拟账号,可选,如果有虚拟账号
}
