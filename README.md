# Web DC API

`web-dc-api` 是面向浏览器的去中心化应用 SDK。它把钱包身份、用户私有数据库、共享 KeyValue、文件、评论、消息、AI 代理、实时通信、白板和支付能力统一在一个 `DC` 实例中。

**应用无需绑定单一服务商，切换接入地址本身不会删除用户已保存的数据。** 项目运维团队提供默认配置，方便开发者快速接入。钱包与登录服务、支付服务、链节点和去中心化云服务节点均可独立替换，也可全部自建。只要接入同一条链、沿用原应用和用户身份，并能访问所需的密钥和数据副本，用户就能继续读取原有数据。详见[默认接入与自建部署](#默认接入与自建部署)。

本文档对应仓库当前 SDK `0.2.72`，示例以当前 TypeScript 类型和实现为准。

## 目录

- [能力总览](#能力总览)
- [默认接入与自建部署](#默认接入与自建部署)
  - [为什么更换接入地址不会丢失数据](#为什么更换接入地址不会丢失数据)
  - [如何切换存储节点](#如何切换存储节点)
- [运行要求](#运行要求)
- [安装](#安装)
- [5 分钟接入](#5-分钟接入)
- [初始化配置](#初始化配置)
- [调用约定与生命周期](#调用约定与生命周期)
- [React 接入](#react-接入)
- [认证](#认证)
- [ThreadDB 用户数据库](#threaddb-用户数据库)
- [KeyValue 共享存储](#keyvalue-共享存储)
  - [主题权限设计技巧](#主题权限设计技巧)
- [文件](#文件)
  - [上传文件夹](#上传文件夹)
  - [遍历目录并按路径读取](#遍历目录并按路径读取)
  - [从代码生成目录](#从代码生成目录)
- [Service Worker 媒体访问](#service-worker-媒体访问)
- [评论](#评论)
  - [鉴权评论主题](#鉴权评论主题)
- [消息与 RTM](#消息与-rtm)
- [AI 代理](#ai-代理)
- [RTC 音视频](#rtc-音视频)
- [实时白板](#实时白板)
- [支付](#支付)
- [缓存与工具](#缓存与工具)
- [高级能力](#高级能力)
- [常见问题](#常见问题)
- [API 索引](#api-索引)

## 能力总览

| 需求 | 模块/导出 | 适合存储或处理 | 关键入口 | 额外前置条件 |
| --- | --- | --- | --- | --- |
| 钱包登录与身份 | `dc.auth` | 登录、签名、解密、用户空间 | `accountLoginWithWallet` | `dc.init()` |
| 用户私有结构化数据 | `dc.db` | 设置、笔记、草稿、个人记录 | `dc.initUserDB`、`create`、`find`、`save` | 登录后初始化数据库 |
| 多用户共享数据 | `dc.keyValue` | 配置、商品、排行榜、全局状态 | `createStore`、`createSharedStore`、`set`、`getWithIndex` | 登录；创建者公钥和权限配置 |
| 类型化 KV 仓储 | `EntityRepository` | 基于 KeyValue 的实体、索引查询 | `save`、`findById`、`findByIndex` | 已获得 `KeyValueDB` |
| 文件与目录 | `dc.file` | 加密上传、CID 下载、目录遍历、流式读取 | `addFile`、`addFolder`、`getFileFromDir`、`getSeekableFileStream` | 登录；保管好加密密钥 |
| 时间线与留言 | `dc.comment` | 动态、评论、回复、点赞/踩/转发 | `addThemeObj`、`publishCommentToTheme` | 登录；明确主题作者 |
| 离线消息箱 | `dc.message` | 通知、私信、稍后拉取的消息 | `sendMsgToUserBox`、`getMsgFromUserBox` | 登录 |
| 在线实时消息 | `dc.rtm` | 在线单聊、在线状态、信令接收 | `login`、`sendMessageToPeer` | RTM Token，或可自动取 Token 的 AI 代理配置 |
| AI 与 MCP | `dc.aiproxy` | 流式模型调用、MCP、异步资源、实时语音 | `DoAIProxyCall`、`GenerateAndPollAIResource` | 服务配置和用户授权 |
| 实时音视频 | `dc.rtc` | 通话、会议、屏幕共享、实时房间消息 | `init`、`callPeer`、`joinRoom` | RTC Token 服务；呼叫信令另需 RTM 登录 |
| 协作白板 | `dc.whiteboard` | 绘制、文档、翻页、视角同步 | `init`、`joinRoom`、`getWhiteboard` | 白板 Token 服务；邀请功能另需 RTM 登录 |
| 支付 | `dc.pay` | 套餐、订单、扫码支付、托管收银台 | `config`、`listRenewPackages`、`createPayOrder` | 支付服务地址 |
| 短期分布式缓存 | `dc.cache` | 有过期时间的临时值 | `setCacheKey`、`getCacheValue` | 登录 |
| 网络与密钥工具 | `dc.client` / `dc.util` | 节点信息、对称密钥、应用信息 | `getHostID`、`createSymmetricKey` | `dc.init()` |

### 三种数据能力怎么选

| 能力 | 数据边界 | 查询方式 | 典型场景 |
| --- | --- | --- | --- |
| ThreadDB (`dc.db`) | 当前用户专属，跨设备同步 | JSON 条件、排序、游标 | 用户设置、笔记、私有业务数据 |
| 普通 KeyValue (`createStore`) | 同一个 key 可按写入用户分别保存 | key、写入者、索引、时间 | 用户提交、排行榜、多人共享记录 |
| 共享 KeyValue (`createSharedStore`) | 同一个 key 全局只保留最新值 | key、索引、时间 | 全局配置、公告、状态标志 |

评论系统适合按时间线组织互动内容；消息箱适合发给指定用户；它们不应替代通用数据库。

## 默认接入与自建部署

你可以先用默认配置接入，再逐项切换到兼容 SDK 接口和协议的服务。全部自建后，应用无需依赖项目运维团队提供的地址或服务，仍可使用相同功能。链节点（DCChain）和去中心化云服务节点（DCStorage）的部署与管理请参考 [dcnetio/dcmanager](https://github.com/dcnetio/dcmanager)。

| 服务 | 如何接入自建服务 |
| --- | --- |
| 钱包与登录 | 部署钱包页面并连接自建登录服务。在首次导入 SDK 前设置 `globalThis.walletOpenOrigin`，版本路径不同时设置 `globalThis.walletOpenVersion`。更换钱包域名后可能需要重新登录，请确认能恢复原应用账号。详见[初始化配置](#初始化配置)。 |
| 支付 | 通过 `dc.pay.config()` 将 `payPeerUrl` 指向自建支付网关。使用托管收银台时，再设置 `hostedPayBaseUrl`。示例见[支付](#支付)。 |
| 链节点 | 创建 `DC` 实例时，用 `wssUrl` 和 `backWssUrl` 指定同一条链的主、备用入口。建议使用独立部署的节点。初始化时主入口连接失败，SDK 会尝试备用入口。 |
| 去中心化云服务节点 | 在 `dc.init()` 前将 `dc.dcutil.defaultPeerId` 设为自建节点的 Peer ID，SDK 会优先连接该节点。若连接失败，SDK 会从链上节点列表中尝试其他节点。 |

### 为什么更换接入地址不会丢失数据

例如，把快速接入示例中的链节点换成已同步到同一条链的自建节点，用户无需重新建库或上传文件。更换入口不会改变数据库 ID、共享主题或文件 CID。

- **用户数据库**通过用户的应用公钥定位。登录后，`dc.initUserDB(collections, schemaVersion, false)` 会查询链上的加密数据库配置。已有配置时，SDK 解密取得原数据库 ID 和密钥，打开本地数据库，或在本地没有副本时从云服务节点同步。
- **共享 KeyValue** 通过 `appId`、主题名和创建者公钥定位。沿用这三项即可按原有权限访问同一主题。
- **文件**通过原 CID 读取。加密文件还需要原解密密钥。

单个接入服务下线可能暂时影响访问，但不会清空已保存的数据。更换登录服务时，请保持 `appInfo.appId` 不变，并确认用户能恢复原应用身份。仅更换支付网关时，无需迁移应用数据库。

### 如何切换存储节点

如果还要停用实际保存数据的旧节点，需要先让新节点持有可用副本。`defaultPeerId` 只设置连接优先级，修改它不会自动完成数据迁移。

1. **配置新节点。** 将自建云服务节点与用户账号绑定，配置为该账号的存储节点。保持旧节点在线，将历史数据和最近的写入同步到新节点。
2. **验证数据。** 在没有本地缓存的浏览器环境中登录原账号。初始化用户数据库后，核对应用公钥和 `dc.dbThreadId`，查询旧记录和最新记录，并用原 CID 下载、解密文件。确认读取来自新节点，避免把旧节点返回的数据误当作已完成同步。
3. **停用旧节点。** 确认新节点能够独立提供所需数据后，再停用旧节点。重要数据建议保留独立副本，避免唯一副本因设备故障而丢失。

完成上述配置后，在链和账号服务正常可用的前提下，即使其他云服务节点离线，只要自己的云服务节点在线且可达，用户就能继续保存自己的数据。

## 运行要求

- SDK 的主要运行目标是现代浏览器，而不是纯 Node.js 服务端。
- 核心能力要求浏览器支持 ES2020、Web Crypto、IndexedDB 和 WebSocket。
- 文件流读取还需要 `ReadableStream`；`wrapWorker` / `exposeDC` 等 Worker 封装需要 Web Worker。只使用核心模块时不必把 Web Worker 视为强制前提。
- 钱包登录会打开钱包页面，请从用户点击等真实交互中触发，避免被浏览器拦截弹窗。
- 摄像头、麦克风、屏幕共享和 Service Worker 需要 HTTPS；本地开发可使用 `localhost`。
- 包入口包含依赖 `window` 等浏览器全局对象的 RTC/白板能力。SSR 框架中不要在服务端模块顶层导入 `web-dc-api`；应从客户端组件加载，或使用关闭 SSR 的动态导入，然后只在客户端创建 `DC`。
- `appId` 是数据命名空间的一部分。上线后不要随意修改，否则应用会访问到不同的数据空间。

## 安装

### npm / pnpm / yarn

```bash
npm install web-dc-api
```

```bash
pnpm add web-dc-api
```

```bash
yarn add web-dc-api
```

包同时提供 ESM、CommonJS 和 TypeScript 类型。应用代码应从包根入口导入：

```ts
import { DC, LogLevel, ThemePermission } from "web-dc-api";
```

不要从 `web-dc-api/lib/...` 或未声明的 `web-dc-api/dist/...` 路径深层导入；包的公开 `exports` 只保证根入口、`web-dc-api/sw.js` 和 `web-dc-api/package.json`。

### CDN

CDN 版本还需要先加载 `grpc-libp2p-client`。建议在生产环境固定版本：

```html
<script src="https://cdn.jsdelivr.net/npm/grpc-libp2p-client@0.0.43/dist/grpc.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/web-dc-api@0.2.72/dist/dc.min.js"></script>
<script>
  const { DC } = WebDcApi;
</script>
```

## 5 分钟接入

下面的示例完成 SDK 初始化、钱包登录、用户数据库初始化、写入和查询。为方便试用，示例的主、备用地址相同。生产环境可按[自建部署说明](#默认接入与自建部署)配置两个独立入口，避免单个入口故障影响初始化。

```ts
import { DC, LogLevel } from "web-dc-api";

const dc = new DC({
  wssUrl: "wss://dcchain.baybird.cn",
  backWssUrl: "wss://dcchain.baybird.cn",
  appInfo: {
    appId: "your-stable-app-id",
    appName: "Your App Name",
    appVersion: "1.0.0",
    appIcon: "https://example.com/icon.png",
    appUrl: window.location.origin,
    themeColor: "#1677ff",
  },
  logLevel: LogLevel.WARN,
});

const initialized = await dc.init(async (step) => {
  // step: 0=模块已注册，1=链已连接，2=DC 节点已连接，3=模块已初始化，4=临时身份已创建
  console.log("DC init step:", step);
});

if (!initialized) {
  throw new Error("DC 初始化失败，请检查链节点地址和网络状态");
}

const auth = dc.auth;
if (!auth) throw new Error("Auth 模块不可用");

// 应在用户点击登录按钮后调用。
const [account, loginError] = await auth.accountLoginWithWallet();
if (loginError || !account) {
  throw loginError ?? new Error("钱包登录失败");
}

console.log("显示账号:", account.nftAccount);
console.log("应用账号:", account.account);
console.log("用户公钥:", dc.publicKey?.string());

const collections = [
  {
    name: "notes",
    schema: {
      type: "object",
      properties: {
        _id: { type: "string" },
        _mod: { type: "number" },
        title: { type: "string" },
        content: { type: "string" },
        createdAt: { type: "number" },
      },
      required: ["_id", "title", "content", "createdAt"],
      additionalProperties: true,
    },
  },
];

// schemaVersion 必须是数字。集合结构变化时递增，例如 1 -> 2。
const schemaVersion = 1;
const [dbInfo, dbError] = await dc.initUserDB(
  collections,
  schemaVersion,
  false,
);
if (dbError || !dbInfo) {
  throw dbError ?? new Error("用户数据库初始化失败");
}

const db = dc.db;
if (!db) throw new Error("Database 模块不可用");

const [noteId, createError] = await db.create(
  dbInfo.id,
  "notes",
  JSON.stringify({
    title: "第一条笔记",
    content: "Hello DC",
    createdAt: Date.now(),
  }),
);
if (createError || !noteId) {
  throw createError ?? new Error("创建笔记失败");
}

const [resultJSON, findError] = await db.find(
  dbInfo.id,
  "notes",
  JSON.stringify({
    sort: { fieldPath: "createdAt", desc: true },
  }),
);
if (findError) throw findError;

const notes = resultJSON ? JSON.parse(resultJSON) : [];
console.log(notes);
```

登录成功后，`account` 的常用字段是：

| 字段 | 类型 | 用途 |
| --- | --- | --- |
| `nftAccount` | `string` | 面向用户显示的账号 |
| `appAccount` | `Uint8Array` | 当前应用专用账号原始字节 |
| `account` | `string` | 应用账号字符串，可用于存储或业务标识 |
| `ethAccount` | `string` | EVM 兼容账号 |
| `dc.publicKey?.string()` | `string` | 当前 DC 身份公钥；钱包登录成功后才是当前用户的应用公钥 |

`dc.init()` 会先创建临时身份，因此不能只用 `dc.publicKey` 是否存在来判断钱包登录状态。业务模块调用前应以 `accountLoginWithWallet()` 成功返回 `Account` 为准；需要在其他代码路径校验时，同时检查 `dc.userInfo` 和 `dc.publicKey`。正常退出请使用 `await dc.exit()`，不要只调用 `auth.exitLogin()` 后继续复用旧身份字段。

## 初始化配置

```ts
new DC({
  wssUrl,
  backWssUrl,
  appInfo,
  swUrl,
  logLevel,
});
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `wssUrl` | 是 | 主链 WebSocket 地址 |
| `backWssUrl` | 是 | 主链连接失败时使用的备用地址；可以和主地址相同 |
| `appInfo.appId` | 业务上必填 | 稳定且唯一的应用 ID，也是数据命名空间的一部分 |
| `appInfo.appName` | 业务上必填 | 钱包及界面显示的应用名称 |
| `appInfo.appVersion` | 否 | 应用展示版本；它不是 ThreadDB 的 schema 版本 |
| `appInfo.appIcon` | 否 | 应用图标 URL |
| `appInfo.appUrl` | 否 | 应用 URL |
| `appInfo.themeColor` | 否 | 钱包页面使用的主题色 |
| `appInfo.rtcAppId` | 否 | RTC/RTM 服务需要的应用 ID |
| `swUrl` | 否 | 文件流 Service Worker 脚本地址；未设置时文件模块会尝试使用同源 `/sw.js` |
| `logLevel` | 否 | SDK 日志级别，例如 `LogLevel.WARN` |

钱包登录选项在每次调用时直接传入，不放在 `appInfo` 中：

```ts
const [account, error] = await dc.auth.accountLoginWithWallet({
  needQuickPassword: false,
  rememberLogin: autoLoginEnabled,
  // 省略 loginMethod，允许优先解锁上次使用的密码账号。
});
```

| 登录参数 | 默认值 | 说明 |
| --- | --- | --- |
| `needQuickPassword` | 密码登录默认开启 | 微信和短信登录始终免快捷密码。 |
| `rememberLogin` | `true` | 传入 DApp 的自动登录开关。开启时允许钱包保存和恢复应用登录，关闭时只保留当页会话。 |
| `loginMethod` | 优先解锁上次使用的密码账号，否则普通手机浏览器为 `"phone"`，其他环境为 `"wechat"` | 可选 `"wechat"`、`"phone"` 或 `"password"`，用户仍可切换。微信/短信只提供应用账号，不提供 EVM 权限。 |

登录请求的 `options.loginMethod` 指定初始入口。登录成功后的 `account.loginMethod` 表示实际完成的方式，类型为 `WalletLoginMethod`。账号密码登录和已保存密码账号的解锁返回 `password`，短信返回 `phone`，微信授权返回 `wechat`。微信首次绑定手机号后仍返回 `wechat`。三种方式均可返回 `ethAccount` 作为创建应用时的默认奖励地址，也都可以使用 Ed25519 应用密钥签名。

升级时先更新 DApp 使用的 SDK 和 wallet-iframe，再启用钱包端的微信、短信地址回传。旧版 SDK 可能把带有 `ethAccount` 的登录误判为密码登录。旧钱包或旧缓存缺少有效的 `loginMethod` 时，该字段为 `undefined`，调用方应将登录方式视为未知。

SDK 按钱包来源和应用 ID 记录密码入口偏好。`password` 记住该入口，`phone` 和 `wechat` 清除偏好。旧会话没有登录方式时保留原选择。该偏好不会授予支付或签名权限。退出或关闭自动登录后，微信 H5 仍可据此跳过登录方式选择框，钱包会检查本地账号并要求解锁。明确指定 `loginMethod` 时优先使用指定入口。要求重新输入账号密码时，同时传入 `loginMethod: "password"` 和 `needQuickPassword: false`。

手动登录、微信回跳和启动恢复都应传入相同的 `rememberLogin` 设置。登录后可调用 `await dc.auth.setRememberLogin(enabled)` 立即保存或移除当前应用的凭据。关闭后当前页面仍能签名。`await dc.exit()` 同时清除当前登录和已保存的记录。是否记住登录与 `needQuickPassword` 相互独立。

旧版 DApp 省略 `rememberLogin` 时，SDK 默认记住登录。如果当前应用的 `localStorage` 中 `dc_auto_login_pref_${appId}` 为 `"0"`，SDK 会按关闭自动登录处理。显式传入的选项优先，SDK 不改写应用偏好。

钱包登录成功且允许记住登录时，SDK 将 `dc_auto_login_session_${appId}` 设为 `"1"`。微信回跳时，SDK 在 `dc.init()` 返回前完成这一步，让按此标记调用 `getLoginInfo()` 的应用能在首次授权后恢复登录。退出、取消记住登录或钱包明确报告无法保存时会移除标记。标记只提示应用尝试恢复，实际登录结果以 SDK 返回的账号为准。

此功能需要同步更新 dcapi 和 wallet-iframe。钱包验签后，将 AES-GCM 加密的应用凭据保存在钱包域的 localStorage，随机密钥保存在 DApp 域，按来源和应用 ID 隔离。旧版加密的 IndexedDB 会话仍可读取。应用私钥只在钱包内使用。浏览器限制存储时仍可手动登录。自动登录开启时，刷新直接调用 `getLoginInfo`，无需 DApp 另存会话标记。

微信浏览器和小程序 WebView 的顶层 H5 页面默认显示“微信授权登录 / 其他登录方式”弹框，无需额外开关。选择其他登录方式时打开钱包 iframe，并进入手机号登录。点击微信授权时，SDK 生成并保存 state，在前端组装授权 URL，经钱包域名根路径的 `/redirect` 中转页进入微信。授权回跳后，SDK 校验 `dc_wechat_state`、恢复原地址（含 query 和 hash），再由隐藏的钱包 iframe 兑换授权码。已绑定账号自动登录，首次使用该应用时自动注册。需要绑定手机号、恢复旧账号或处理错误时才显示表单。微信回跳始终免快捷密码。

默认公众号 AppID 来自 `config.prod.json`。使用其他公众号时，在导入 SDK 前设置 `globalThis.walletWechatOfficialAppId`，并使其与登录服务的 `WECHAT_OFFICIAL_APP_ID` 一致。部署此入口需配套更新 dcapi、wallet-web 和 login-server。

微信授权会重新加载 DApp。`dc.init()` 识别并完成当前应用的微信回跳，沿用发起授权时的登录选项。成功后可直接读取 `dc.userInfo`。授权失败仍允许 SDK 初始化成功，`init()` 的布尔值只表示初始化结果。普通启动不会自动向钱包查询已保存的账号。

已有应用在初始化后首次调用 `getLoginInfo()` 或 `accountLoginWithWallet()` 时会复用本次微信登录结果（含失败），无需解析微信参数。推荐启动时统一调用 `getLoginInfo()` 更新页面和用户数据库。即使本地没有 threadID 或登录标记也应读取登录结果。SDK 无法直接更新 DApp 的界面状态。

```ts
// 在 dc.init() 成功后执行，未提供自动登录开关的应用可以省略参数。
const [account, error] = await dc.auth.getLoginInfo({ rememberLogin: autoLoginEnabled });
if (!error && account?.nftAccount) {
  await onLoginSuccess(account); // 与手动登录共用账户状态更新和用户数据库初始化逻辑
}
```

请等待调用结束再决定是否展示登录页。没有可恢复的会话时保留手动登录入口，由用户点击后调用 `accountLoginWithWallet()`。同一实例、同一应用且记住登录设置一致时，并发的 `getLoginInfo()` 共享一次处理结果。回跳校验失败时本次调用不会改用缓存账号。

此流程需要配套更新 dcapi 和 wallet-web。SDK 仍能处理旧流程中的 `dc_wechat_ticket`。授权回跳依赖当前标签页的 sessionStorage，回调被消费后刷新需重新发起授权。中转页允许浏览器省略 Referer，DApp 在回跳后使用本次授权的 state 恢复登录。

`dc.init()` 可重复调用；实例已经初始化时会直接返回 `true`。应用中应复用一个实例，避免建立重复的 P2P 和数据库连接。

文件模块初始化时会自动尝试注册 Service Worker。浏览器不支持、页面不是 HTTPS/localhost 或脚本不存在时，注册失败只会记录日志，不会导致整个 `dc.init()` 失败；不需要媒体 Range 请求或 seek 时可忽略该能力。SDK 构建产物包含 `dist/sw.js`，但浏览器要求 Service Worker 与应用同源，因此接入方仍需把它部署到应用根目录。完整步骤见 [Service Worker 媒体访问](#service-worker-媒体访问)。

## 调用约定与生命周期

### 两类错误返回方式

数据、文件、认证、评论等模块通常返回元组：

```ts
const [value, error] = await operation();
if (error) throw error;
```

部分更新/删除方法直接返回 `Error | null`：

```ts
const error = await dc.db?.save(threadId, "notes", JSON.stringify(note));
if (error) throw error;
```

RTM、RTC、白板和支付的大多数方法失败时会抛异常，应使用 `try/catch`：

```ts
try {
  await dc.rtm?.sendMessageToPeer(receiverPubkey, "hello");
} catch (error) {
  console.error(error);
}
```

不要只判断返回值是否为空而忽略 `error`；空值有时表示“记录不存在”，有时表示操作失败。

### 推荐生命周期

```text
创建单例 DC
  -> dc.init()
  -> 用户手势触发 accountLoginWithWallet()
  -> 按需初始化 ThreadDB / RTM / RTC / 白板
  -> 使用业务模块
  -> dc.exit() 清理当前身份字段和钱包登录态
  -> dc.shutdown() 关闭模块、数据库、gRPC 和 P2P 连接
```

页面只是切换路由时通常不需要 `shutdown()`。只有整个应用退出或确定不再使用 SDK 时才关闭实例。

## React 接入

推荐把实例和初始化 Promise 一起做成单例，避免 React Strict Mode 或并发渲染创建多个连接。钱包登录仍应放在按钮点击事件中。

```ts
// src/lib/dc-client.ts
import { DC, LogLevel } from "web-dc-api";

let dcInstance: DC | null = null;
let initializing: Promise<DC> | null = null;

export function getDC(): Promise<DC> {
  if (dcInstance?.isInitialized()) return Promise.resolve(dcInstance);
  if (initializing) return initializing;

  initializing = (async () => {
    const dc = new DC({
      wssUrl: import.meta.env.VITE_DC_WSS_URL,
      backWssUrl: import.meta.env.VITE_DC_BACK_WSS_URL,
      appInfo: {
        appId: import.meta.env.VITE_DC_APP_ID,
        appName: "Your App",
        appVersion: "1.0.0",
        appUrl: window.location.origin,
      },
      logLevel: LogLevel.WARN,
    });

    if (!(await dc.init())) throw new Error("DC 初始化失败");
    dcInstance = dc;
    return dc;
  })().catch((error) => {
    initializing = null;
    throw error;
  });

  return initializing;
}

export async function disposeDC(): Promise<void> {
  if (dcInstance) await dcInstance.shutdown();
  dcInstance = null;
  initializing = null;
}
```

```tsx
import { getDC } from "./lib/dc-client";

export function LoginButton() {
  const login = async () => {
    const dc = await getDC();
    const auth = dc.auth;
    if (!auth) throw new Error("Auth 模块不可用");

    const [account, error] = await auth.accountLoginWithWallet();
    if (error || !account) throw error ?? new Error("登录失败");

    console.log("logged in:", account.nftAccount);
  };

  return <button onClick={login}>使用 DC 钱包登录</button>;
}
```

在 Next.js、Nuxt 等 SSR 项目中，将上述文件只从客户端组件加载，或使用关闭 SSR 的动态导入。当前包入口不是 Node.js/SSR 安全入口：即使服务端不调用 `new DC()`，顶层导入也可能访问 `window`，因此不能先在服务端静态导入再延迟初始化。

## 认证

应用开发者最常用的是以下方法：

```ts
const auth = dc.auth;
if (!auth) throw new Error("Auth 模块不可用");

const [account, loginError] = await auth.accountLoginWithWallet();
const [currentAccount, infoError] = await auth.getLoginInfo();

const payload = new TextEncoder().encode("content to sign");
const [signature, signError] = await auth.sign(payload);

// 推荐退出方式：同时退出钱包，并清理公钥、dbThreadId、EVM 地址和账号备份连接。
await dc.exit();
```

`auth.exitLogin()` 只调用钱包侧退出，不会清理 `DC` 上的身份字段。`dc.exit()` 的清理范围更完整，但当前实现不会把 `dc.userInfo` / `dc.accountInfo` 置空，也不会关闭模块和网络连接；因此登录判断应同时检查 `dc.userInfo` 和 `dc.publicKey`，彻底停止 SDK 则另行调用 `dc.shutdown()`。

其他认证能力包括钱包消息签名、EIP-712 签名、NFT 账号绑定、应用账号生成、用户空间检查和存储套餐续订。普通 DApp 不应自行实现账号密码托管流程，优先使用钱包登录。

## ThreadDB 用户数据库

ThreadDB 用于当前用户的私有结构化数据。`dc.initUserDB()` 会创建或恢复用户数据库，并设置 `dc.dbThreadId`；同步和维护任务会在后台继续运行。

### Schema 规则

- 每个 collection 必须有唯一 `name` 和 JSON Schema。
- Schema 必须声明字符串类型的 `_id`，它是记录主键。创建数据时可省略，由 SDK 在校验前生成；保存时必须带回已有 `_id`。
- Schema 还应声明可索引的 `_mod` 字段，但不要把它放进 `required`。SDK 会移除调用方传入的 `_mod`，再写入自己的修改时间标记和索引，业务代码不要覆盖它。
- `schemaVersion` 是正整数，不是 `"1.0.0"`。集合字段或索引变化时递增。
- `reset=true` 会重建数据库并导致原数据丢失，只能用于明确的开发调试场景。

### CRUD

```ts
const db = dc.db;
if (!db || !dc.dbThreadId) throw new Error("请先调用 initUserDB");

const [id, createError] = await db.create(
  dc.dbThreadId,
  "notes",
  JSON.stringify({ title: "Draft", content: "...", createdAt: Date.now() }),
);
if (createError || !id) throw createError ?? new Error("create failed");

const [oneJSON, oneError] = await db.findByID(dc.dbThreadId, "notes", id);
if (oneError) throw oneError;
const note = oneJSON ? JSON.parse(oneJSON) : null;

if (note) {
  note.title = "Published";
  const saveError = await db.save(
    dc.dbThreadId,
    "notes",
    JSON.stringify(note),
  );
  if (saveError) throw saveError;
}

const [listJSON, listError] = await db.find(
  dc.dbThreadId,
  "notes",
  JSON.stringify({
    condition: "createdAt > 1700000000000",
    ors: [{ condition: "title = 'Pinned'" }],
    sort: { fieldPath: "createdAt", desc: true },
    seek: "",
  }),
);
if (listError) throw listError;

const deleteError = await db.delete(dc.dbThreadId, "notes", id);
if (deleteError) throw deleteError;
```

常用补充接口：`has`、`deleteMany`、`modifiedSince`、`getDBRecordsCount`、`refreshDBFromDC`、`syncDBToDC`、`exportDBToFile`。

## KeyValue 共享存储

KeyValue 主题由 `(appId, theme, themeAuthor)` 唯一定位。`themeAuthor` 是创建该主题的用户公钥，必须作为应用配置长期保存；它不一定等于当前登录用户。

### 命名、类型和权限

- 普通主题会自动补 `keyvalue_` 前缀。
- `KeyValueStoreType.Public` 主题名必须以 `_pub` 结尾；具备可用 SDK 身份的用户无需额外 `READ` 授权即可读取，写入仍需授权。
- `KeyValueStoreType.Auth` 的读取和写入都需要相应授权。
- `createStore` 为每个写入用户保留同 key 的独立值。
- `createSharedStore` 自动规范化为 `keyvalue_shared_` 前缀，同 key 全局只保留时间戳最新值。
- 创建时传入的空间小于 100 MiB 会在实现中提升到 100 MiB。

权限使用 `ThemePermission` 枚举；主题创建者始终具有 `ADMIN` 权限。

### 创建或获取共享主题

```ts
import {
  Direction,
  KeyValueStoreType,
  toSharedTheme,
} from "web-dc-api";

const keyValue = dc.keyValue;
if (!keyValue || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录");
}

const appId = dc.appInfo.appId;
const themeAuthor = "creator-public-key-from-app-config";
const theme = toSharedTheme("global_config_pub");

let [store, storeError] = await keyValue.getStore(
  appId,
  theme,
  themeAuthor,
);

if (!store && dc.publicKey.string() === themeAuthor) {
  [store, storeError] = await keyValue.createSharedStore(
    appId,
    theme,
    100 * 1024 * 1024,
    KeyValueStoreType.Public,
  );
}

if (storeError || !store) {
  throw storeError ?? new Error("主题不存在，且当前用户不是创建者");
}

const settings = { theme: "dark", language: "zh-CN" };
const indexes = [
  { key: "kind", type: "string", value: "settings" },
  { key: "updatedAt", type: "number", value: Date.now() },
];

// 公共主题只代表“已登录用户无需额外 READ 授权”。这里仍只允许主题作者更新全局配置。
if (dc.publicKey.string() === themeAuthor) {
  const [saved, timestamp, setError] = await keyValue.set(
    store,
    "app_settings",
    JSON.stringify(settings),
    JSON.stringify(indexes),
  );
  if (setError || !saved) throw setError ?? new Error("KV 写入失败");
  console.log("server timestamp:", timestamp);
}
```

获取共享主题时，必须把 `toSharedTheme(...)` 的结果传给 `getStore`。如果用普通主题名获取，再用 `createSharedStore` 创建，两次实际访问的主题名不同。

### 主题权限设计技巧

`ThemePermission` 是互斥状态枚举，不是位掩码。不要用 `READ | WRITE` 组合，也不要用数值大小比较权限：

| 权限 | KeyValue 中的实际能力 | 建议用途 |
| --- | --- | --- |
| `NONE` | 无读写权限 | 撤销授权或用户主动退出 |
| `APPLY` | 只有申请状态，不授予数据访问 | 用户申请加入，等待管理员审批 |
| `READ` | 可读，不可写 | 观察者、审核员 |
| `WRITE` | 可读写 | 编辑者、普通成员 |
| `ADMIN` | 可读写，并可管理其他用户权限 | 主题管理员；按最小人数授予 |
| `ONLY_WRITE` | 可写，但不获得主题读取权限，也不能修改授权信息 | 匿名投稿、设备上报、只收集不公开的数据 |
| `DEVICE` | 物联网管理扩展权限 | 仅用于配套的 IoT 流程 |
| `QUERY` | 查询服务专用权限 | AI/服务查询流程，不可替代 `READ` |
| `NOT_EXIST` | 服务端表示“没有授权记录”的哨兵值 | 不要主动配置给用户 |

存储类型决定读取边界，用户权限决定写入能力：

| 存储类型 | 读取 | 写入 |
| --- | --- | --- |
| `KeyValueStoreType.Auth` | `READ`、`WRITE`、`ADMIN` | `WRITE`、`ADMIN`、`ONLY_WRITE` |
| `KeyValueStoreType.Public` | 已登录用户无需额外 `READ` 授权 | `WRITE`、`ADMIN`、`ONLY_WRITE` |

主题作者或已有 `ADMIN` 权限的用户可以配置其他用户。状态码 `0` 才表示成功：

```ts
import { ThemePermission } from "web-dc-api";

const editorPubkey = "editor-public-key";
const [authStatus, authError] = await keyValue.configAuth(
  store,
  editorPubkey,
  ThemePermission.WRITE,
  "content editor",
);
if (authError || authStatus !== 0) {
  throw authError ?? new Error(`授权失败，状态码：${authStatus}`);
}

// 撤销该用户权限，并同样检查状态码。
const [revokeStatus, revokeError] = await keyValue.configAuth(
  store,
  editorPubkey,
  ThemePermission.NONE,
  "revoked",
);
if (revokeError || revokeStatus !== 0) {
  throw revokeError ?? new Error(`撤销失败，状态码：${revokeStatus}`);
}

// 当前用户可在界面展示操作按钮前查询自身权限；服务端仍会再次鉴权。
const [ownAuth, ownAuthError] = await keyValue.GetUserOwnAuth(store);
if (ownAuthError) throw ownAuthError;
console.log("current permission:", ownAuth?.permission);
```

`authPubkey` 传 `"all"` 可设置未单独授权用户的默认权限；某个用户的单独记录优先于 `"all"`。这个能力应谨慎使用：

- 共享配置不要授予 `"all" + WRITE`，否则任何登录用户都能覆盖同一个 key。
- 收集型业务可使用 `KeyValueStoreType.Auth` 的普通存储，并授予 `"all" + ONLY_WRITE`；用户可提交数据，但不能枚举或读取其他用户数据。
- 权限初始化应放在受控的管理员/部署流程中，不要在每次客户端启动时重复执行。
- `remark` 适合角色、分组等业务元数据，不要存放密钥或其他敏感信息。
- 权限列表可用 `store.getDbAuthList(limit, seekKey)`，或 `keyValue.getDbAuthList(store, limit, seekKey)` 分页读取；把返回的 `nextSeekKey` 传入下一页，直到它为空。

### 读取值和元数据

KeyValue 的原始读取结果包含业务值和 DC 元数据：

```text
<value>$$$dckv_extra$$$<metadata-json>
```

直接 `JSON.parse(raw)` 会失败，应先拆分：

```ts
function parseKVValue<T>(raw: string): {
  value: T;
  meta: { dc_timestamp?: number; dc_opuser?: string };
} {
  const separator = "$$$dckv_extra$$$";
  const index = raw.indexOf(separator);
  const valuePart = index >= 0 ? raw.slice(0, index) : raw;
  const metaPart = index >= 0 ? raw.slice(index + separator.length) : "{}";
  return {
    value: JSON.parse(valuePart) as T,
    meta: JSON.parse(metaPart || "{}"),
  };
}

const [raw, getError] = await keyValue.get(store, "app_settings");
if (getError) throw getError;
if (raw) console.log(parseKVValue(raw));

// indexValue 传空字符串表示不限定具体值；这里按更新时间倒序读取。
const [recentJSON, recentError] = await keyValue.getWithIndex(
  store,
  "updatedAt",
  "",
  {
    type: "number",
    limit: 10,
    seekKey: "",
    direction: Direction.Reverse,
    offset: 0,
  },
);
if (recentError) throw recentError;
console.log(recentJSON ? JSON.parse(recentJSON) : []);

const [recordCount, countError] = await keyValue.getRecordCount(store);
if (countError) throw countError;
console.log("records:", recordCount);
```

常用补充接口：`getValues`、`getBatch`、`getWithTimeOrder`、`setWithCount`、`getDBCount`、`getDbAuthList`、`GetUserOwnAuth`、`GetUserAuth`。删除一个 key 时使用 `set(store, key, "", "")`。

共享审核库按申请版本批量查询时，使用 `getBatch(store, keys.join(","), themeAuthor)`，每次最多 100 个键。升级后的节点对全部为有效 `rv4_` 审核键的批次按顺序返回，每行有且仅有一个键。只有该键明确返回 JSON null 才能判定待审核。旧节点空响应、错误或顺序不匹配均标为未确认，打开详情核对原申请和当前决定。

### 类型化仓储

SDK 导出 `BaseEntity`、`EntityRepository`、`Entity`、`Column`、`Index` 和 `composeCompositeIndexValue`。它们建立在 KeyValue 之上，提供实体校验、保存、局部更新、主键查询、单字段/复合索引查询及分页读取。

```ts
import { BaseEntity, EntityRepository } from "web-dc-api";

class Product extends BaseEntity {
  id = "";
  name = "";
  category = "";
  price = 0;

  validate() {
    if (!this.id || !this.name) throw new Error("invalid product");
  }
}

const products = new EntityRepository(Product, keyValue, store);
await products.save(
  Product.from({ id: "p-1", name: "Keyboard", category: "hardware", price: 299 }),
);
const product = await products.findById("p-1");
```

仓储使用 KeyValue 的索引规则；需要 `findByIndex` 时，应通过装饰器或底层 `set` 预先建立对应索引。

## 文件

文件模块支持普通文件、目录、完整下载、流式读取、可 seek 流和本地缓存。

```ts
import { UploadStatus } from "web-dc-api";

const fileModule = dc.file;
const util = dc.util;
if (!fileModule || !util || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录并确认 File/Util 模块可用");
}

const input = document.querySelector<HTMLInputElement>("#file");
const file = input?.files?.[0];
if (!file) throw new Error("请选择文件");

// 空字符串表示不加密；加密时必须由业务安全保存密钥。
const encryptionKey = util.createSymmetricKey().toString();

const [cid, uploadError] = await fileModule.addFile(
  file,
  encryptionKey,
  (status, uploadedBytes) => {
    if (status === UploadStatus.UPLOADING) {
      console.log("uploaded bytes:", uploadedBytes);
    }
  },
);
if (uploadError || !cid) throw uploadError ?? new Error("上传失败");

const [bytes, downloadError] = await fileModule.getFile(cid, encryptionKey);
if (downloadError || !bytes) {
  throw downloadError ?? new Error("下载失败");
}
const blobUrl = URL.createObjectURL(new Blob([bytes as BlobPart]));

// createFileStream 返回 ReadableStream | null，不是 [stream, error] 元组。
const stream = await fileModule.createFileStream(cid, encryptionKey);

// 视频跳转或大文件分段读取。
const seekable = await fileModule.getSeekableFileStream(cid, encryptionKey);
seekable.seek(1024 * 1024);
const chunk = await seekable.read(256 * 1024);
```

可 seek 流会按“CID/目录路径 + 解密密钥”在内存中缓存约 100 秒；重复获取时可能返回同一个可变流实例。直接调用 `seek()` / `read()` 的多个消费者不要并发共享同一实例，需要重新开始时先 `seek(0)`，需要强制新建时可调用 `fileModule.clearFileCache(cid)`。`createReadableStream()` 默认从当前 `getPosition()` 开始，但之后使用独立的流位置，不会推进实例位置；必须从头读取时传 `{ start: 0 }`。

### 上传文件夹

浏览器选择文件夹时必须同时设置 `webkitdirectory` 和 `multiple`；SDK 使用每个文件的 `webkitRelativePath` 还原多级目录：

```html
<input id="folder" type="file" webkitdirectory multiple />
```

```ts
import { UploadStatus } from "web-dc-api";

const folderInput = document.querySelector<HTMLInputElement>("#folder");
const folderFiles = folderInput?.files;
if (!folderFiles?.length) throw new Error("请选择文件夹");

// 整个目录共用一个密钥；不加密时传空字符串。
const folderEncryptionKey = dc.util!.createSymmetricKey().toString();
const [folderCid, folderError] = await dc.file!.addFolder(
  folderFiles,
  folderEncryptionKey,
  (status, totalBlocks, processedBlocks) => {
    if (status === UploadStatus.UPLOADING) {
      console.log(`folder blocks: ${processedBlocks}/${totalBlocks}`);
    }
  },
);
if (folderError || !folderCid) {
  throw folderError ?? new Error("文件夹上传失败");
}
```

进度回调中的 `totalBlocks` / `processedBlocks` 是 DC 接收的数据块数量，不等同于用户选择的源文件数量。上传时 SDK 会在根目录加入内部所有者标记 `dc_ownuser`；目录列表会自动隐藏它，业务代码不要自行创建同名文件。

### 遍历目录并按路径读取

```ts
import { cidNeedConnect } from "web-dc-api";

// 首次读取一个独立根 CID 时使用 NEED，让 SDK 先连接保存该对象的节点。
const [entries, listError] = await dc.file!.getFolderFileList(
  folderCid,
  cidNeedConnect.NEED,
  true, // true=递归列出所有后代；false=只列当前层
);
if (listError || !entries) {
  throw listError ?? new Error("目录读取失败");
}

const target = entries.find(
  (entry) => entry.Type === 0 && entry.Path === "docs/readme.txt",
);
if (!target) throw new Error("目录内文件不存在");

const [result, fileError] = await dc.file!.getFileFromDir(
  folderCid,
  target.Path,
  folderEncryptionKey,
);
if (fileError || !(result instanceof Uint8Array)) {
  throw fileError ?? new Error("目标路径不是文件");
}
console.log(new TextDecoder().decode(result));

// 大文件、视频或 Range 请求优先使用可 seek 流，避免一次加载完整内容。
const folderStream = await dc.file!.getSeekableFileStreamFromDir(
  folderCid,
  target.Path,
  folderEncryptionKey,
);
folderStream.seek(1024 * 1024);
const folderChunk = await folderStream.read(256 * 1024);
console.log("file size:", folderStream.getSize(), "chunk:", folderChunk.length);
```

目录项字段含义：

| 字段 | 含义 |
| --- | --- |
| `Name` | 当前文件或目录名 |
| `Type` | `0` 为文件，`1` 为目录 |
| `Hash` | 当前项的 CID |
| `Path` | 相对根目录的路径，可直接传给 `getFileFromDir` / `getSeekableFileStreamFromDir` |
| `Size` | 文件在 UnixFS 中的存储字节数；目录为 `0`，加密文件包含分块加密开销 |
| `Content` | 仅 `getFolderFileListWithContent` 的文件项包含完整字节内容 |

`getFileFromDir` 的路径指向文件时返回 `Uint8Array`，指向目录时返回该目录的一级列表，因此必须用 `instanceof Uint8Array` 收窄类型。`getFolderFileListWithContent(cid, key, recursive, peerAddr?)` 会逐个下载并把所有文件内容放进内存，只适合小目录；大目录应先获取列表，再按路径读取单个文件或使用可 seek 流。已通过其他目录操作连接到同一根 CID 时才使用 `cidNeedConnect.NOT_NEED`，普通业务的首次读取应使用 `NEED`。

### 从代码生成目录

没有原生文件夹选择框时，可把路径和内容转换成 `FileList`，再复用 `addFolder`：

```ts
const [generatedFiles, generateError] = dc.file!.createCustomFileList(
  {
    "docs/readme.txt": "hello DC",
    "config/app.json": JSON.stringify({ language: "zh-CN" }),
    "assets/data.bin": new Uint8Array([1, 2, 3]),
  },
  "release",
);
if (generateError || !generatedFiles) {
  throw generateError ?? new Error("目录生成失败");
}

const [generatedFolderCid, generatedUploadError] = await dc.file!.addFolder(
  generatedFiles,
  "",
  (status, total, processed) => console.log(status, total, processed),
);
if (generatedUploadError || !generatedFolderCid) {
  throw generatedUploadError ?? new Error("生成目录上传失败");
}
```

`addFolderInLocal` 只把目录构建到当前浏览器节点的本地块存储，不会向 DC 注册或持久化上传，适合本地预处理和调试，不能代替正式的 `addFolder`。拿到未知 CID 时可用 `isFileOrDir(cid)` 判断 `file`、`directory` 或 `unknown`；该判断需要相关 UnixFS 数据在当前连接中可访问。

加密密钥一旦丢失，SDK 无法恢复加密文件。不要把密钥写进公开 KeyValue 或业务日志。使用下述 Service Worker URL 播放加密媒体时，协议会把密钥放在 URL 路径中；敏感内容应优先使用文件流 API，或确保网关、监控和访问日志不会记录 `/dc/ipfs/` 路径。

## Service Worker 媒体访问

SDK 提供的 [assets/sw.js](assets/sw.js) 会在构建时复制为 npm 包内的 `dist/sw.js`，并可通过包子路径 `web-dc-api/sw.js` 定位。它只拦截同源的 `GET /dc/ipfs/` 请求，把 CID、可选解密密钥和 Range 请求通过 `MessageChannel` 交给页面中的 `dc.file` 处理，适合直接为 `<video>`、`<audio>`、PDF 或其他需要 HTTP Range 的组件提供 URL。

### 1. 将脚本部署到应用根目录

Service Worker 不能从 jsDelivr 等第三方域名跨域注册，也不能直接把 `node_modules` 路径交给浏览器。安装 npm 包后，将脚本复制到框架的静态资源目录，并确保最终可通过应用同源的 `/sw.js` 访问：

```bash
# Vite、Next.js、Nuxt 等项目通常会把 public/ 映射到站点根目录。
cp node_modules/web-dc-api/dist/sw.js public/sw.js
```

建议把复制动作加入应用构建流程，避免升级 SDK 后继续使用旧脚本。CDN 接入也必须先下载再由应用域名托管，不能直接把 CDN URL 设为 `swUrl`。把下面的 `VERSION` 替换为一个实际已发布、且包内包含 `dist/sw.js` 的版本号：

```bash
VERSION="<已发布版本号>"
curl -L "https://cdn.jsdelivr.net/npm/web-dc-api@${VERSION}/dist/sw.js" \
  -o public/sw.js
```

当前仓库构建并打包 `0.2.72` 时会包含 `dist/sw.js`；是否已发布到 npm 以实际 registry 版本为准。如果项目锁定在不包含该文件的旧版本，先升级依赖再执行复制；以后升级 SDK 时也应让应用内的 `/sw.js` 与依赖版本同步。

脚本必须部署在站点根级路径，例如 `/sw.js` 或 `/dc-ipfs-sw.js`。如果放在 `/assets/sw.js`，浏览器默认只授予 `/assets/` 作用域，无法拦截 `/dc/ipfs/`。当前自动注册流程不适用于无法部署根级 Service Worker 的子路径应用；这类应用应直接使用 `getFile`、`createFileStream` 或 `getSeekableFileStream`。

### 2. 配置并检查注册状态

部署为默认 `/sw.js` 时可以省略 `swUrl`；修改文件名时必须传同源、根级 URL：

```ts
const dc = new DC({
  wssUrl,
  backWssUrl,
  appInfo,
  // 默认值就是 "/sw.js"；自定义时也要放在站点根目录。
  swUrl: "/dc-ipfs-sw.js",
});

if (!(await dc.init())) throw new Error("DC 初始化失败");

console.log("Service Worker ready:", dc.swInited);
```

`dc.swInited` 表示注册流程是否取得 `ServiceWorkerRegistration`，不保证当前页面已经被 worker 控制；首次安装后如果控制台提示尚未接管，可等待 `controllerchange` 或刷新一次页面。`dc.swInited === false` 不会阻止其他模块工作。此时依次检查：页面是否为 HTTPS/localhost、脚本 URL 是否返回 JavaScript 而不是 SPA HTML、响应是否为同源、脚本是否位于根路径，以及浏览器控制台中的注册错误。更新已部署脚本后可调用根入口导出的 `updateServiceWorker()`；`isServiceWorkerActive()` 可检查当前页面作用域内的注册是否已有 active worker。

### 3. 构造媒体 URL

未加密文件和目录内文件的 URL 格式分别为：

```text
/dc/ipfs/<cid>/<filename>
/dc/ipfs/<folder-cid>/<relative/path/to/file>
```

目录 URL 的相对路径使用 `getFolderFileList` 返回的 `Path`，不要加上传时的根文件夹名。路径含空格、中文或 `#` 等字符时，应逐段编码，Service Worker 消息处理会在查找目录项前解码：

```ts
function encodeDcFilePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

const directoryMediaUrl =
  `/dc/ipfs/${folderCid}/${encodeDcFilePath("videos/演示 01.mp4")}`;
```

例如把已上传视频交给原生播放器：

```ts
const video = document.querySelector<HTMLVideoElement>("#preview-video");
if (!video) throw new Error("缺少视频元素");

const safeName = encodeURIComponent(file.name || "video.mp4");
video.src = `/dc/ipfs/${cid}/${safeName}`;
video.controls = true;
```

加密文件使用 `/dc/ipfs/<cid>_<decryptKey>/<filename>`。密钥会出现在浏览器可见的 URL 路径中，可能被历史记录、错误上报、代理或服务器访问日志采集，因此不要把这种 URL 用于高敏感内容：

```ts
const encryptedMediaUrl =
  `/dc/ipfs/${cid}_${encryptionKey}/${encodeURIComponent(file.name)}`;
```

Service Worker 会透传 `Content-Range`、`Content-Length` 和 `Accept-Ranges`。它支持单段 `bytes=start-end`、`bytes=start-` 和 `bytes=-suffixLength`，每次响应最多读取 3 MiB；不支持多段 Range。语法错误、空文件或越界范围返回 `416`，页面中的其他文件处理失败返回 `502`，找不到可处理请求的页面客户端返回 `503`，最终响应等待超过 60 秒返回 `504`。无 Range、未加密且不超过 5 MiB 的完整响应会缓存到 IndexedDB `dc-ipfs-cache`；Range 响应和带解密密钥的响应不会持久化，避免缓存解密后的内容。

## 评论

一个评论主题由 `appId + theme + themeAuthor` 定位。创建主题的当前登录用户就是 `themeAuthor`。

```ts
import { CommentType, OpenFlag } from "web-dc-api";

const comment = dc.comment;
if (!comment || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录");
}

const theme = "article_42_comments";
const themeAuthor = dc.publicKey.string();

const [createStatus, createError] = await comment.addThemeObj(
  theme,
  OpenFlag.PUBLIC,
  50 * 1024 * 1024,
);
if (createError) throw createError;
console.log("theme status:", createStatus);

const [commentKey, publishError] = await comment.publishCommentToTheme(
  theme,
  themeAuthor,
  CommentType.Comment,
  JSON.stringify({ text: "这是一条评论", createdAt: Date.now() }),
  OpenFlag.PUBLIC,
  "", // refercommentkey：回复时传被引用评论的 key
);
if (publishError || !commentKey) {
  throw publishError ?? new Error("评论发布失败");
}

const [comments, listError] = await comment.getThemeComments(
  theme,
  themeAuthor,
  0,
  1,  // 0=从旧到新，1=从新到旧
  0,
  20,
  "",
);
if (listError) throw listError;
console.log(comments);
```

评论开放标志的主要模式：

下表描述普通主题名的行为。这里的“公开”指具备可用 SDK 身份的用户无需额外主题授权，并不代表匿名、无身份访问；`auth_` 前缀会额外强制读取鉴权，并使写入也进入权限检查。

| 值 | 名称 | 主题行为 |
| --- | --- | --- |
| `0` | `PUBLIC` | 已登录用户无需额外主题授权即可读写 |
| `1` | `PRIVATE` | 按主题授权投稿，默认仅本人、主题作者与该主题个人 ADMIN 可见。作者或符合下述 v2 条件的管理员可精选 |
| `2` | `AUTH` | 建立权限列表并对写入鉴权；配合 `auth_` 主题名实现读写都鉴权 |
| `3` | `AUTH_WRITE` | 写入需授权；使用非 `auth_` 主题名时已登录用户无需额外授权即可读 |
| `4` | `REPORTED` | 服务端举报/审核状态，不要用它创建主题 |

`addThemeObj` 的第二个参数是主题开放模式；`publishCommentToTheme` 的第五个参数只是当前评论的可见性，只应传 `OpenFlag.PUBLIC` 或 `OpenFlag.PRIVATE`，不要在这两个位置混用语义。点赞、踩和转发使用 `CommentType.Up`、`CommentType.Down`、`CommentType.Transfer`；私密评论精选公开使用 `setObjCommentPublic`。

主题作者仍用原签名。升级作者节点和备份节点后，支持 `dc.comment.delegatedPublishComment === true` 的 SDK 也允许该主题单独授权的 ADMIN 用本人签名逐条公开。保持原 themeAuthor，传入完整的 blockheight/commentCid。SDK 将请求路由至作者节点。只适用于私密鉴权评论主题，不适用于 _noall、授权列表、KV、虚拟账号代签或全员权限。返回码为 0 且无错误后，按原键回读 status=0。旧节点拒绝时不可绕过。公开列表、单条详情和回读都使用 `getThemeComments`。受保护主题的个人历史副本保留提交时状态，普通第三人不能通过 `getUserComments` 查看这些副本。

### 鉴权评论主题

完全私有的成员主题应同时使用 `auth_` 前缀和 `OpenFlag.AUTH`。前缀负责触发读取鉴权，开放标志负责建立权限列表并触发写入鉴权：

```ts
import { OpenFlag, ThemePermission } from "web-dc-api";

const authTheme = "auth_project_42";
const authThemeAuthor = dc.publicKey!.string();

const [themeStatus, themeError] = await dc.comment!.addThemeObj(
  authTheme,
  OpenFlag.AUTH,
  50 * 1024 * 1024,
);
if (themeError || themeStatus !== 0) {
  throw themeError ?? new Error(`主题创建失败，状态码：${themeStatus}`);
}

const memberPubkey = "member-public-key";
const [memberStatus, memberError] = await dc.comment!.configAuth(
  authThemeAuthor,
  authTheme,
  memberPubkey,
  ThemePermission.WRITE,
  "project member",
);
if (memberError || memberStatus !== 0) {
  throw memberError ?? new Error(`成员授权失败，状态码：${memberStatus}`);
}
```

常见权限模式：

- 完全私有成员区：主题名使用 `auth_*`，开放模式使用 `OpenFlag.AUTH`；读成员授予 `READ`，可发言成员授予 `WRITE`。
- 公开浏览、成员发言：主题名不要以 `auth_` 开头，开放模式使用 `OpenFlag.AUTH_WRITE`，发言成员授予 `WRITE`。
- 只允许提交、不允许普通成员读取：使用 `auth_* + OpenFlag.AUTH`，提交者授予 `ONLY_WRITE`。
- 用户申请加入：用户只能为自己配置 `APPLY`；管理员审核后再改成 `READ` 或 `WRITE`。`APPLY` 本身没有读写能力。
- 移除成员：管理员把该用户配置为 `NONE`；普通 `READ` / `WRITE` 用户也可以把自己设为 `NONE` 退出。

`comment.configAuth` 的参数顺序是 `(themeAuthor, theme, authPubkey, permission, remark)`，与 KeyValue 的 `(store, authPubkey, permission, remark)` 不同。`authPubkey="all"` 同样表示默认权限，用户单独授权会覆盖它。授权列表使用 `getThemeAuthList` 分页读取；权限判断必须以服务端结果为准，前端隐藏按钮只能改善交互，不能替代鉴权。

平台代管多个应用命名空间时，`addThemeObj`、`publishCommentToTheme`、`getThemeComments` 和 `setObjCommentPublic` 支持可选 `appId` 覆盖当前 `dc.appInfo.appId`。普通应用不要传该参数，保持使用当前应用命名空间即可。回复评论仍使用 `CommentType.Comment`，并把被回复评论的 key 放在 `refercommentkey`。

## 消息与 RTM

### DC 直接消息 (`dc.message`)

已初始化 DC 的页面可通过同一个 libp2p 节点直接收发在线消息，不需要钱包登录，不经过 RTM 或消息箱：

```ts
const off = dc.message.onDirectMessage("video-cut/v1", ({ peerId, message }) => {
  // peerId 来自经过认证的 libp2p 连接；业务层应检查允许的发送方。
  console.log(peerId, message);
});
console.log(dc.message.getDirectPeerId());
console.log(dc.message.getDirectAddresses()); // 将可达 multiaddr 提供给对端
await dc.message.sendDirectMessage(
  "/.../p2p/receiver-peer-id", // 或地址簿中已知的 Peer ID，不是钱包公钥
  "video-cut/v1",
  JSON.stringify({ kind: "command", id: "unique-id" }),
  { timeoutMs: 10000, signal: abortController.signal },
);
off();
```

协议为 `/dc/direct-message/1.0.0`，每条 JSON 帧上限 64 KiB。发送成功仅确认对端存在对应主题的监听，不代表业务执行成功；结果应另发消息回传。双方必须支持此协议，并有可用的 DC/WebRTC/中继连接。断线时直接消息失败，不自动转消息箱。

同源多个独立页面应在 `new DC({...})` 中分别传入不同的 `nodeNamespace`（例如 `video-cut-a`、`video-cut-b`），隔离节点私钥及 Helia 存储。不传时保持原来的存储名称；同一 namespace 不适合同时创建多个节点实例。

### 离线消息箱 (`dc.message`)

消息箱适合通知和无需保持在线的私信：

```ts
const message = dc.message;
if (!message || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录并确认 Message 模块可用");
}

const [messageId, sendError] = await message.sendMsgToUserBox(
  "receiver-public-key",
  JSON.stringify({ type: "notification", text: "订单已更新" }),
);
if (sendError) throw sendError;

const [inbox, inboxError] = await message.getMsgFromUserBox(20);
if (inboxError) throw inboxError;
for (const item of inbox || []) {
  // 接受原始 protobuf 字段或 toJSON() 的 base64 字段，验签、检查接收者/应用后解密。
  const { sender, message: text, id } = await message.decodeUserBoxMessage(item);
  console.log(sender, text, id);
}
console.log(messageId);
```

### 在线实时消息 (`dc.rtm`)

钱包已登录时，RTM 的 `userId` 固定使用当前 `dc.publicKey.string()`，此时传入其他 `userId` 会被覆盖。接收事件依赖 `login()` 建立的长连接；主动发送默认使用独立的短连接。

```ts
const rtm = dc.rtm;
if (!rtm || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录并确认 RTM 模块可用");
}

const rtmConfig = {
  appId: dc.appInfo.appId,
  themeAuthor: "rtm-config-author-public-key",
  configTheme: "realtime_services",
  serviceName: "aliyun-rtm",
};

rtm.on("onMessageReceived", ({ message, userId, sessionId }) => {
  console.log("RTM message:", { message, userId, sessionId });
});

await rtm.login(rtmConfig);

const status = await rtm.sendMessageToPeer(
  "receiver-public-key",
  JSON.stringify({ type: "chat", text: "hello" }),
  true,
  true,
);
console.log("send status:", status); // success | offline | failed

const online = await rtm.queryPeerOnlineStatus("receiver-public-key");
console.log("online:", online);

// 不再接收实时消息时调用。
await rtm.logout();
```

`sendMessageToPeer` 的第四个参数为 `true` 时，实时发送或 ACK 失败会尝试转入 `dc.message` 离线消息箱；返回 `offline` 表示消息箱写入成功，不表示对方已经收到或执行业务；写入失败（包括 `[null, error]`）返回 `failed`。接收方需主动调用 `getMsgFromUserBox` 并解码处理；RTM 登录不会自动消费消息箱。业务方应使用稳定命令 ID 做持久化去重，因为 ACK 丢失可能导致在线与离线重复投递。

RTM 的 ACK 标识现按完整消息的 SHA-256 计算，避免相同前缀的 JSON 命令互相确认；通信双方应一并更新 SDK，旧版仅按前 16 字节确认的客户端与新版混用会导致 ACK 超时并可能触发离线兜底。

RTM 本身只提供登录、点对点发送、在线状态和事件监听。频道邀请、通话和群组会话由 RTC/白板模块提供，不存在 `rtm.createPeerChannel()` 或 `rtm.subscribeChannel()`。

## AI 代理

AI 代理把模型、MCP Server、鉴权和额度配置保存在 DC 侧。普通调用者只需要管理员提供的四元组：`appId`、`themeAuthor`、`theme`、`service`。

### 设置默认服务并调用

```ts
import { AIStreamResponseFlag } from "web-dc-api";

const ai = dc.aiproxy;
if (!ai || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录并确认 AIProxy 模块可用");
}

const configError = await ai.SetAICallConfig({
  appId: dc.appInfo.appId,
  themeAuthor: "ai-config-author-public-key",
  theme: "default",
  service: "openai-compatible-chat",
  path: "/v1/chat/completions",
  model: "your-model",
});
if (configError) throw configError;

const controller = new AbortController();
let answer = "";

const [status, callError] = await ai.DoAIProxyCall(
  { signal: controller.signal, streamIdleTimeoutMs: 60_000 },
  JSON.stringify({
    messages: [{ role: "user", content: "介绍一下 DC API" }],
    stream: true,
  }),
  false,
  (flag, content, errorMessage) => {
    if (
      flag === AIStreamResponseFlag.STREAMING ||
      flag === AIStreamResponseFlag.STREAMING_REASON
    ) {
      answer += content;
    } else if (flag === AIStreamResponseFlag.CONNECTION_CLOSED) {
      console.log("complete:", answer);
    } else if (errorMessage) {
      console.error("AI stream error:", flag, errorMessage);
    }
  },
);
if (callError) throw callError;
console.log("call status:", status);
```

请求体由目标服务决定，并不统一限定为 OpenAI 格式。调用 MCP 通用服务且需要流式响应时，在 `SetAICallConfig.headers` 或单次调用的 `headers` 参数中设置 `"Dc-Stream": "true"`。

### 其他 AI 能力

- `GenerateAndPollAIResource`：提交图片、视频、文档等异步生成任务，自动轮询并提取资源。
- `PollAITaskResult` / `DownloadAIResourceContent`：手动控制任务轮询和结果下载。
- `GetUserAIProxyAuth` / `GetUserOwnAIProxyUsage`：查询授权和使用量。
- `CreateSimpleRealtimeVoiceSession`：使用主题四元组快速创建实时语音会话。
- `CreateAliyunTranscriptionSession`：实时转写/翻译和多模型协议适配。
- `CreateConversationalVoiceSession`：OpenAI Realtime 协议风格的实时语音对话。
- `CreateVoiceSession` / `CreateAudioSocket`：自定义运行时、WebSocket 和音频适配器。

完整实时语音示例见 [实时语音调用.md](实时语音调用.md)。

管理员可使用 `createProxyConfig`、`configAIProxy`、`configAuth` 管理服务和额度。不要把第三方 API Key 或模型服务密钥硬编码在公开前端源码中；应由受控管理员流程写入代理配置。

## RTC 音视频

RTC 的呼叫信令依赖全局 RTM。双方都应先登录钱包、调用 `rtm.login()`，再初始化 RTC。

```ts
const rtm = dc.rtm;
const rtc = dc.rtc;
if (!rtm || !rtc || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录并确认 RTM/RTC 模块可用");
}

const realtimeConfig = {
  appId: dc.appInfo.appId,
  themeAuthor: "realtime-config-author-public-key",
  configTheme: "realtime_services",
  serviceName: "aliyun-rtc",
};

await rtm.login({ ...realtimeConfig, serviceName: "aliyun-rtm" });
await rtc.init({
  ...realtimeConfig,
  channelId: "rtc-bootstrap",
  enableRTM: true,
  videoProfile: "HD",
});

rtc.on("onCallRequest", async ({ callerId, channelId, mediaType }) => {
  console.log("incoming call:", callerId, mediaType);
  // 用户点击接听后执行：
  await rtc.acceptCall(callerId, channelId);
  await rtc.joinRoom(channelId, {
    audioPublish: true,
    videoPublish: true,
    screenPublish: false,
  });
});

// 主叫方：发送邀请后需要自己进入房间等待。
const channelId = await rtc.callPeer("callee-public-key", "video");
await rtc.joinRoom(channelId, {
  audioPublish: true,
  videoPublish: true,
  screenPublish: false,
});

const localVideo = document.querySelector<HTMLElement>("#local-video");
if (localVideo) await rtc.setDisplayLocalVideo(localVideo);

await rtc.muteLocalMic(true);
await rtc.muteLocalCamera(false);

// 通话结束。
await rtc.endCall("callee-public-key", channelId);
await rtc.leaveChannel();
rtc.destroy();
```

### 原生 WebRTC 点对点模式

将 `transport` 设为 `"p2p"` 后，SDK 不会申请阿里云 RTC Token、不会加入阿里云 RTC 房间，也不会触发 RTC 计费。全局 RTM 仅负责交换已加密且签名的 offer、answer 和 ICE candidate；音视频、屏幕共享及已连通后的定向消息均通过浏览器的 `RTCPeerConnection` 承载。

双方都必须先完成 RTM 登录和 `rtc.init()`，然后沿用现有 `callPeer -> joinRoom` / `onCallRequest -> acceptCall -> joinRoom` 调用顺序：

```ts
const rtm = dc.rtm;
const rtc = dc.rtc;
if (!rtm || !rtc || !dc.publicKey) throw new Error("请先完成钱包登录");

// RTM 仍是信令通道；此处配置为应用现有的 RTM 服务。
await rtm.login({
  appId: dc.appInfo.appId,
  themeAuthor: "realtime-config-author-public-key",
  configTheme: "realtime_services",
  serviceName: "aliyun-rtm",
});

await rtc.init({
  appId: dc.appInfo.appId,
  channelId: "p2p-bootstrap",
  transport: "p2p",
  webrtc: {
    // 使用自己部署、短期凭证的 STUN/TURN。不要把长期 TURN 密码写进浏览器代码。
    iceServers: [
      { urls: "stun:stun.example.com:3478" },
      { urls: "turn:turn.example.com:3478", username: "short-lived-user", credential: "short-lived-password" },
    ],
    encryptSignaling: true, // 默认 true：使用钱包 Ed25519 身份加密并签名信令
  },
});

rtc.on("onCallRequest", async ({ callerId, channelId }) => {
  // 在用户确认接听后执行。
  await rtc.acceptCall(callerId, channelId);
  await rtc.joinRoom(channelId, { audioPublish: true, videoPublish: true, screenPublish: true });
});

const channelId = await rtc.callPeer("callee-public-key", "video");
await rtc.joinRoom(channelId, { audioPublish: true, videoPublish: true, screenPublish: true });
```

连接成功后可监听 `onSelectedCandidatePair`：`transport: "direct"` 表示选中的 ICE 候选不是 relay；`"turn-relay"` 表示 NAT 环境要求 TURN 中继。WebRTC 的媒体始终使用 DTLS-SRTP 加密，但 TURN 中继不是物理直连，因此“去中心化”不应理解为可以在对称 NAT、企业防火墙或移动网络下完全省去中继基础设施。`iceServers` 为空时只会尝试 host candidate，通常仅适用于同一局域网或具备公网直连条件的双方。

点对点模式的 `sendMessageToPeer(peerId, message)` 在 data channel 建立后优先直连发送；未建立或断开期间自动回退到 RTM。`sendMessageToSession` 在 P2P 模式只发给当前唯一对端，不具备阿里云房间的多人广播/混音能力；三人以上会议应继续使用现有 `transport: "aliyun"`，或引入 SFU 架构。

关键约束：

- `callPeer` 只发送邀请并生成频道，不会自动 `init` 或 `joinRoom`。
- 被叫方监听 `onCallRequest`，接听后调用 `acceptCall` 和 `joinRoom`。
- `joinRoom` 的 `audioPublish`、`videoPublish` 和当前实现中的 `screenPublish` 默认均为 `true`。在阿里云模式，不需要屏幕共享时应显式传 `screenPublish: false`，避免预申请该权限；P2P 模式不会因 `screenPublish` 采集屏幕，仍须显式调用 `startScreenShare`。纯协作会话应将三项都设为 `false`。
- `onCallAccept`、`onCallReject`、`onCallEnd` 用于同步 UI 状态。
- 屏幕共享使用 `startScreenShare` / `stopScreenShare`。
- 摄像头切换使用 `getCameras` / `switchCamera`。
- 游戏或协作会话使用 `createPersistentSession` / `acceptPersistentSession`，再以关闭音视频发布的选项进入房间。
- `fetchAuthInfo` 可让应用自行提供 Token；未提供时可通过 AI 代理配置自动获取。
- `transport` 省略时仍为 `"aliyun"`，现有 RTC 调用保持原有行为。P2P 模式必须显式配置 `transport: "p2p"`，且双方版本都需支持该信令协议。

## 实时白板

直接加入白板房间需要白板 Token 配置，不要求先登录 RTM；只有使用呼叫或邀请信令时才依赖全局 RTM。

```ts
const whiteboard = dc.whiteboard;
if (!whiteboard) throw new Error("Whiteboard 模块不可用");
const userId = dc.publicKey?.string();
if (!dc.userInfo || !userId) throw new Error("请先完成钱包登录");

const roomId = "design-review-room";
await whiteboard.init({
  appId: dc.appInfo.appId,
  userId,
  channelId: roomId,
  themeAuthor: "realtime-config-author-public-key",
  configTheme: "realtime_services",
  serviceName: "aliyun-whiteboard",
});

await whiteboard.joinRoom(roomId);
const board = await whiteboard.getWhiteboard(roomId);
const container = document.querySelector<HTMLElement>("#whiteboard");
if (!container) throw new Error("缺少白板容器");

await board.open(container);
board.setToolType(2); // 也可使用底层白板 SDK 的 ShapeType
board.undo();
board.redo();

await whiteboard.leaveChannel();
await whiteboard.clear();
```

白板实例支持绘图工具、图片/PDF、文档与页面、快照、上传、视角同步和事件监听。邀请能力使用 `callPeer` / `acceptCall` 或 `createWhiteboardSession` / `acceptWhiteboardInvite`；调用这些方法前应先完成 `dc.rtm.login()`。

## 支付

支付模块的方法大多直接返回结果或抛异常。使用前配置部署环境提供的地址：

```ts
import { PaymentPackageTypeValue } from "web-dc-api";

const pay = dc.pay;
const payAccount = dc.accountInfo?.account ?? dc.publicKey?.string();
if (!pay || !dc.userInfo || !payAccount) {
  throw new Error("请先完成钱包登录并确认 Pay 模块可用");
}

pay.config({
  payPeerUrl: "/dns4/pay-peer.example.com/tcp/443/wss/p2p/PEER_ID",
  hostedPayBaseUrl: "https://pay.example.com/pay",
});

const packages = await pay.listRenewPackages(
  PaymentPackageTypeValue.STORAGE_PURCHASE,
  dc.appInfo.appId,
);

const selected = packages[0];
if (!selected?.amountCents) throw new Error("没有可购买套餐");

const returnUrl = pay.markCurrentUrlAsPayReturn("STORAGE_PURCHASE");
const checkoutUrl = pay.buildHostedCheckoutUrl({
  account: payAccount,
  packageCode: selected.packageCode,
  packageName: selected.displayName,
  amountCents: selected.amountCents,
  returnUrl,
});

window.location.assign(checkoutUrl);
```

托管收银台链接默认携带当前应用的 `appInfo.appId`。跨应用支付时，在 `createPayOrder` 和 `buildHostedCheckoutUrl` 中传入相同的 `dappid`。

支付能力包括：

- 套餐读取：买家使用 `listRenewPackages`；推荐人查看自己按等级可推广的套餐使用 `listPromotablePackages`；单套餐与续期信息使用 `getPackageInfo`、`getRenewalDays`。
- 原生扫码：`createPayOrder`、`getNativePrepayCodeUrl`、`queryPaymentResult`。
- 订单列表：`listPaymentOrders`。
- 托管收银台：`buildHostedCheckoutUrl` 和支付回跳/本地待支付状态辅助方法。
- 开发者套餐管理：`applyBusinessPackage`、`getAllPackagesConfig`、`deleteBusinessPackage`。
- 套餐类型：模型调用、应用发布、存储扩容、平台 SVIP、自由定价。

金额字段统一按“分”处理。套餐返回值会保留 `theme`、`themeAuthor`、`themeAppid` 以及 AI 套餐关联字段，业务侧应原样使用服务端返回的主题归属信息。`payPeerUrl` 必须是可被 libp2p 解析的 multiaddr，不是普通 HTTPS URL。

## 缓存与工具

```ts
const cache = dc.cache;
if (!cache || !dc.userInfo || !dc.publicKey) {
  throw new Error("请先完成钱包登录并确认 Cache 模块可用");
}

// setCacheKey 接收 value 并返回生成的 key；expire 单位为秒，默认一天。
const [cacheKey, setError] = await cache.setCacheKey(
  JSON.stringify({ preview: true }),
  3600,
);
if (setError || !cacheKey) throw setError ?? new Error("缓存失败");

const [cachedValue, getError] = await cache.getCacheValue(cacheKey);
if (getError) throw getError;
console.log(cachedValue);

const [host, hostError] = await dc.client?.getHostID() ?? [null, null];
if (hostError) throw hostError;
console.log(host?.peerID, host?.reqAddr);

const symmetricKey = dc.util?.createSymmetricKey();
console.log(symmetricKey?.toString());
```

`dc.util` 还提供 Thread key 创建、链上应用信息设置/查询和 IPFS 请求处理。

## 高级能力

根入口还导出以下高级能力：

- `registerServiceWorker`、`isServiceWorkerActive`、`updateServiceWorker`：配合包内 `sw.js` 让媒体 URL 支持 Range 请求和 seek；需要 HTTPS 或 localhost。
- `exposeDC`、`wrapWorker`：通过 Comlink 在 Web Worker 中运行或访问 `DC`。
- `ModuleSystem`、`CoreModuleName`、各核心 Module 类：自定义模块集成。
- `KeyManager`、`Ed25519PrivKey`、`Ed25519PubKey`：底层密钥能力。
- `createLogger`、`configureLogger`、`LogLevel`：日志配置。
- `Errors`：SDK 公开错误集合。

这些 API 面向基础设施或高级封装。普通业务优先使用 `dc.auth`、`dc.db`、`dc.keyValue` 等模块入口。

## 常见问题

### 切换接入服务后看不到旧数据，怎么办？

先核对链网络和 `appInfo.appId`，再对比登录后的 `dc.publicKey.string()` 与切换前的应用公钥。钱包域名变更后可能需要重新登录，即使显示的账号名相同，也应确认应用公钥一致。如果身份一致，请检查原数据副本是否可访问、同步是否完成，以及解密密钥是否可用。排查期间保留原节点和浏览器本地数据，避免调用 `clearBrowserCache()` 或用 `reset=true` 重建数据库。详见[如何切换存储节点](#如何切换存储节点)。

### `dc.auth`、`dc.db` 等为什么是 `null`？

模块 getter 只有在实例注册且 `dc.init()` 成功后可用。先检查 `await dc.init()` 的布尔返回值，不要继续使用初始化失败的实例。

### 钱包窗口没有打开

确保 `accountLoginWithWallet()` 由点击事件直接触发，页面允许弹窗，并检查 `appInfo.appUrl`、钱包域名和 HTTPS 配置。

### 用户数据库升级没有生效

`initUserDB` 的第二个参数必须是数字，并在 Schema 变化时递增。不要传应用版本字符串。生产环境不要通过 `reset=true` 强制升级。

### KeyValue 能写但读取后 `JSON.parse` 失败

`get` 返回的字符串尾部带 `$$$dckv_extra$$$` 元数据。先按本文的 `parseKVValue` 拆分，或使用 `EntityRepository`。

### 找不到共享主题

确认 `appId`、创建者公钥和主题名完全一致。共享主题应通过 `toSharedTheme()` 统一名称；公共主题还必须以 `_pub` 结尾。

### 权限配置成功但仍然无法读写

先确认 `configAuth` 返回状态码为 `0`，再核对 `(appId, theme, themeAuthor)` 是否与创建主题时完全一致。不要混用 `OpenFlag` 和 `ThemePermission`：前者是评论主题开放模式，后者才是用户权限。KeyValue 的 `Auth` / `Public` 类型和评论主题的 `auth_` 命名前缀还会影响读取边界，具体规则见“主题权限设计技巧”和“鉴权评论主题”。

### 目录上传后找不到文件

使用 `getFolderFileList` 返回的 `Path`，不要自行拼接上传时的根文件夹名；首次读取根 CID 使用 `cidNeedConnect.NEED`，并传回上传时相同的解密密钥。通过 Service Worker URL 访问含中文、空格或 `#` 的路径时，需要对每个路径段分别执行 `encodeURIComponent`。

### 评论列表为空

检查主题作者公钥是否为真正创建者，并确认主题/单条评论的开放标志与当前用户权限匹配。分页方向 `1` 表示从新到旧。

### RTM 能发消息但收不到

发送使用短连接不代表接收长连接已经建立。接收方必须成功执行 `rtm.login()` 并保持页面连接，同时注册 `onMessageReceived`。

### RTC 邀请发出后没有画面

`callPeer` 不会自动入房。主叫需要 `joinRoom(channelId)`；被叫需要在接听后 `acceptCall` 再 `joinRoom`，并为本地/远端视频设置 DOM 容器。

### 页面退出后仍有连接或设备占用

先执行模块级清理，例如 `rtm.logout()`、`rtc.leaveChannel()`、`rtc.destroy()`、`whiteboard.leaveChannel()`，应用彻底退出时再执行 `dc.shutdown()`。

### 可以用 `clearBrowserCache()` 修复数据问题吗？

该方法会关闭底层资源，清除 LocalStorage、SessionStorage、CacheStorage，并在浏览器支持数据库枚举时删除 IndexedDB；它还会尝试清除页面脚本可访问的 Cookie、注销当前源的全部 Service Worker，随后刷新页面。该操作不能清除 `HttpOnly` 等不可由 JavaScript 访问的 Cookie，且属于破坏性调试操作。不要作为普通登出逻辑，也不要在未向用户说明的情况下调用。

## 从旧版 README 迁移

| 旧写法/说明 | `0.2.72` 正确行为 |
| --- | --- |
| `appInfo.appDesc` | 当前 `APPInfo` 没有该字段；使用 `appName`、`appIcon`、`appUrl` 等 |
| `initUserDB(collections, "1.0.0", false)` | 第二个参数为数字 schema 版本，例如 `1` |
| 钱包登录返回 `AccountInfo` 且含 `appAccount` | `accountLoginWithWallet()` 返回 `Account`；公钥使用 `dc.publicKey` |
| `const [stream, err] = createFileStream(...)` | 返回 `ReadableStream | null`，不是元组 |
| `getFolderFileList(cid, false, true)` | 第二个参数不是布尔值；使用 `cidNeedConnect.NEED` 或 `cidNeedConnect.NOT_NEED` |
| `getWithIndex(..., null, options)` | 类型签名要求字符串；空字符串表示不限定索引值 |
| 直接 `JSON.parse(await keyValue.get(...))` | 先拆分 `$$$dckv_extra$$$` 元数据 |
| `SetAICallConfig({ configTheme, serviceName })` | 字段名为 `theme` 和 `service` |
| AI 流状态 `3=完成` | 使用 `AIStreamResponseFlag`；`CONNECTION_CLOSED=4` |
| `rtm.createPeerChannel` / `subscribeChannel` | RTM 无这些方法；实时点对点用 `sendMessageToPeer`，会话/频道用 RTC 或白板 |
| 创建公共 KV 必须是固定应用作者 | 主题作者是实际创建该主题的当前登录用户；读取时必须使用该公钥 |

## API 索引

README 负责接入路径和常用模式，完整签名以 TypeScript 声明为准：

- 主类与生命周期：[lib/dc.ts](lib/dc.ts)
- 公开入口：[lib/index.ts](lib/index.ts)
- 认证：[lib/interfaces/auth-interface.ts](lib/interfaces/auth-interface.ts)
- 文件：[lib/interfaces/file-interface.ts](lib/interfaces/file-interface.ts)
- Service Worker 脚本：[assets/sw.js](assets/sw.js)
- ThreadDB：[lib/interfaces/database-interface.ts](lib/interfaces/database-interface.ts)
- KeyValue：[lib/interfaces/keyvalue-interface.ts](lib/interfaces/keyvalue-interface.ts)
- 评论：[lib/interfaces/comment-interface.ts](lib/interfaces/comment-interface.ts)
- 消息：[lib/interfaces/message-interface.ts](lib/interfaces/message-interface.ts)
- AI 代理：[lib/interfaces/aiproxy-interface.ts](lib/interfaces/aiproxy-interface.ts)
- RTM：[lib/interfaces/rtm-interface.ts](lib/interfaces/rtm-interface.ts)
- RTC：[lib/interfaces/rtc-interface.ts](lib/interfaces/rtc-interface.ts)
- 白板：[lib/interfaces/whiteboard-interface.ts](lib/interfaces/whiteboard-interface.ts)
- 支付：[lib/interfaces/pay-interface.ts](lib/interfaces/pay-interface.ts)
- 缓存与工具：[lib/interfaces/cache-interface.ts](lib/interfaces/cache-interface.ts)、[lib/interfaces/util-interface.ts](lib/interfaces/util-interface.ts)

## 本仓库开发

`dcnode/net/pb/dcnet.proto` 是 DCNode RPC 协议的唯一来源。协议发生变化时，
在 `dcnode` 与 `dcapi` 同级目录下执行 `npm run gen:dcnet-proto`，不要直接修改
`dcapi/lib/proto/dcnet.proto` 或其生成文件。

```bash
npm install
npm run gen:dcnet-proto
npm run check:proto-sync
npm test
npm run build
bash scripts/check-browser-compat.sh
```

`npm test` 使用 Node.js 内置测试运行器（要求 Node.js 22 或更高），只运行不需要链节点、钱包、Token 或服务端配置的单元测试。目前覆盖 HTTP Range 解析、文件缓存路径、编码、行读取和基础实体行为；它适合在每次提交和发布工作流中稳定执行。`npm run test:build` 会执行构建和浏览器兼容检查。

完整集成验证不包含在默认测试中：它需要部署环境提供 `wssUrl`、`backWssUrl`、应用信息、可登录的钱包，以及按功能启用的 AI/RTM/RTC/白板/支付服务与 Token 配置。涉及真实链上数据、权限、文件、消息或实时通话时，应使用隔离的测试应用 ID、测试账户和测试服务端环境执行端到端验证，避免依赖生产数据或把密钥写入仓库。

`npm run build` 还会把 `assets/sw.js` 复制到 `dist/sw.js`；发布前应确认二者内容一致，确保 npm/CDN 使用者能取得 Service Worker。

DCNode 协议由维护者在发布前手动同步。需要校验时，确保 `dcnode` 与 `dcapi` 位于同级目录，再执行 `npm run check:proto-sync`；GitHub 发布工作流和 `npm publish` 不再自动检出 dcnode 或阻止发布。
