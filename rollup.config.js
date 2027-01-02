import { dedupeUmd } from './scripts/dedupe-umd.mjs';
import resolve from "@rollup/plugin-node-resolve";
import commonjs from "@rollup/plugin-commonjs";
import typescript from "@rollup/plugin-typescript";
import json from "@rollup/plugin-json";
import terser from "@rollup/plugin-terser";
import babel from "@rollup/plugin-babel";
import replace from "@rollup/plugin-replace";
import inject from "@rollup/plugin-inject";

import dts from "rollup-plugin-dts";
import fs from "fs";
import { fileURLToPath } from "url";

// Read package.json without using import assertions to avoid loader issues
const __dirname = fileURLToPath(new URL("./", import.meta.url));
const pkg = JSON.parse(
  fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);
const serviceWorkerSource = fileURLToPath(
  new URL("./assets/sw.js", import.meta.url),
);
const serviceWorkerOutput = fileURLToPath(
  new URL("./dist/sw.js", import.meta.url),
);

const copyServiceWorkerPlugin = {
  name: "copy-service-worker",
  buildStart() {
    this.addWatchFile(serviceWorkerSource);
  },
  writeBundle() {
    fs.copyFileSync(serviceWorkerSource, serviceWorkerOutput);
  },
};

// 外部依赖（这些将不会被打包进最终文件）
const external = [
  "html2canvas",
  "dompurify",
  "canvg",
  ...Object.keys(pkg.dependencies || {}),
  ...Object.keys(pkg.devDependencies || {}),
  ...Object.keys(pkg.peerDependencies || {}),
  // 注意：如果你需要 uint8arrays 被打包，请确保它不在这些列表中，或者手动从 external 数组中过滤掉
];

console.log("NODE_ENV:", process.env.NODE_ENV);
const isProduction = process.env.NODE_ENV === "production";

const splitOnUnescapedSlashHelper = `
const splitOnUnescapedSlash = (path) => {
  const parts = [];
  let start = 0;
  for (let index = 0; index < path.length; index += 1) {
    if (path[index] === "/" && (index === 0 || path[index - 1] !== "\\\\")) {
      parts.push(path.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(path.slice(start));
  return parts;
};
`;

// iOS WeChat's JavaScriptCore cannot parse lookbehind regexes. These two IPFS
// internals only use lookbehind to split an unescaped path separator, which can
// be expressed without regex syntax that older JavaScript engines reject.
const legacyPathSplitCompatibility = {
  name: "legacy-path-split-compatibility",
  transform(code, id) {
    const normalizedId = id.replaceAll("\\", "/").split("?")[0];
    const importerSplit = "path.split(/(?<!\\\\)\\//).filter(Boolean)";
    const exporterSplit = "path\n        .split(/(?<!\\\\)\\//g)";

    if (normalizedId.endsWith("ipfs-unixfs-importer/dist/src/utils/to-path-components.js")) {
      if (!code.includes(importerSplit)) return null;
      return {
        code: `${splitOnUnescapedSlashHelper}\n${code.replace(importerSplit, "splitOnUnescapedSlash(path).filter(Boolean)")}`,
        map: null,
      };
    }

    if (normalizedId.endsWith("ipfs-unixfs-exporter/dist/src/walk-path/index.js")) {
      if (!code.includes(exporterSplit)) return null;
      return {
        code: `${splitOnUnescapedSlashHelper}\n${code.replace(exporterSplit, "splitOnUnescapedSlash(path)")}`,
        map: null,
      };
    }

    return null;
  },
};

const basePlugins = [
  legacyPathSplitCompatibility,
  // 🔧 注意：inject插件会在所有格式中注入导入
  // 对于ESM构建，process和buffer应该由使用方提供或通过import maps处理
  replace({
    preventAssignment: true,
    values: {
      // 替换process.env等常见用法为浏览器兼容版本
      'process.env.NODE_ENV': JSON.stringify('production'),
      'process.browser': 'true',
      // 屏蔽 @dingrtc/shared 内置的阿里云日志上报 URL，避免浏览器控制台出现
      // ERR_CONNECTION_CLOSED 错误（Image beacon 请求改为 data: URI 不发起网络请求）
      'https://onertc-client-zb.cn-zhangjiakou.log.aliyuncs.com/logstores/webtracking/track?APIVersion=0.6.0': 'data:,',
    },
  }),
  json(),
  babel({
    babelHelpers: "bundled",
    compact: false, // 禁用压缩，避免大文件的性能优化提示
    presets: [
      [
        "@babel/preset-env",
        {
          targets: {
            esmodules: true,
          },
          modules: false,
        },
      ],
    ],
  }),
];

// 🔧 UMD 专用压缩配置 (仅用于 CDN .min.js 版本)
const umdCompressionPlugin = terser({
  compress: {
    drop_console: ["debug", "trace"], // 保留 info/warn/error
    drop_debugger: true,
  },
  format: {
    comments: false,
  },
});

// 全局变量名
const GLOBAL_NAME = "WebDcApi";

// 🔧 优化的 resolve 配置
const getResolveConfig = (isBrowser = true) => ({
  preferBuiltins: false,
  browser: isBrowser,
  // 🔧 添加导出条件，帮助正确解析模块
  exportConditions: isBrowser
    ? ["module", "browser", "import", "default"]
    : ["module", "import", "default"],
  mainFields: ["module", "browser", "main"],
  dedupe: ["uint8arrays"],
  // 🔧 为浏览器环境提供替代方案
  alias: isBrowser ? {
    'process': 'process/browser',
    'buffer': 'buffer',
  } : {},
});

// 🔧 优化的 commonjs 配置
const getCommonJSConfig = () => ({
  transformMixedEsModules: true,
  // include: ["node_modules/**"],
  // 🔧 强制转换这些模块
  requireReturnsDefault: "auto",
});

// 高级优化策略
const manualChunks = (id) => {
  // 调试信息：查看正在处理的文件
  if (!id.includes("node_modules")) return null;

  const pathParts = id.split("node_modules/")[1].split("/");
  const packageName = pathParts[0].startsWith("@")
    ? `${pathParts[0]}/${pathParts[1]}`
    : pathParts[0];

  // 🔧 只分离最大的、最独立的包
  const largeIndependentPackages = {
    "polkadot-api": ["@polkadot/api"],
    protobuf: ["protobufjs"],
    "helia-core": ["helia"], // 只分离核心，插件保留在主包
    "babel-tools": ["@babel/parser", "@babel/traverse"], // Babel 工具
    // 🔧 可以安全添加的大包（相对独立）
    validation: ["ajv"], // JSON Schema 验证，相对独立
    jwt: ["jose"], // JWT 库，相对独立
    cache: ["lru-cache"], // 缓存库，独立
  };

  for (const [chunkName, packages] of Object.entries(
    largeIndependentPackages,
  )) {
    if (packages.some((pkg) => packageName.includes(pkg))) {
      return chunkName;
    }
  }

  return null; // 其他所有包都保留在主 chunk
};

// 警告过滤器
const onwarn = (warning, warn) => {
  const warningString = warning.toString();
  const warningMessage = warning.message || '';
  
  // 忽略 @noble/ciphers 的注解警告
  if (warning.code === 'INVALID_ANNOTATION' || warningMessage.includes('@__NO_SIDE_EFFECTS__')) {
    if ((warning.id && warning.id.includes('@noble/ciphers')) || warningMessage.includes('@noble/ciphers')) {
      return;
    }
  }
  
  // 忽略 @polkadot 的注解警告
  if (warning.code === 'INVALID_ANNOTATION' || warningMessage.includes('/*#__PURE__*/')) {
    if ((warning.id && warning.id.includes('@polkadot')) || warningMessage.includes('@polkadot')) {
      return;
    }
  }
  
  // 忽略来自 node_modules 的循环依赖警告
  if (warning.code === 'CIRCULAR_DEPENDENCY' || warningMessage.includes('Circular depend')) {
    if (warningMessage.includes('node_modules') || (warning.ids && warning.ids.some(id => id.includes('node_modules')))) {
      return;
    }
  }
  
  // 忽略 detect-browser 的 this 重写警告
  if (warning.code === 'THIS_IS_UNDEFINED' || warningMessage.includes('this" has been rewritten')) {
    if ((warning.id && warning.id.includes('detect-browser')) || warningMessage.includes('detect-browser')) {
      return;
    }
  }
  
  // 忽略 protobufjs 的 eval 警告
  if (warning.code === 'EVAL' || warningMessage.includes('eval')) {
    if ((warning.id && warning.id.includes('protobufjs')) || warningMessage.includes('protobufjs')) {
      return;
    }
  }
  
  // 显示其他警告
  warn(warning);
};

export default [
  // 先构建内存占用最高的 UMD，避免压缩时还保留 ESM、CJS 的编译缓存。
  // UMD格式
  // ⚠️ 变更：开启 SourceMap (虽然会被压缩，但有 Map 文件)
  {
    input: "lib/index.ts",
    output: {
      file: "dist/dc.min.js",
      format: "umd",
      name: GLOBAL_NAME,
      sourcemap: true, // ✅ 开启 Source Map
      intro: `var global = typeof window !== 'undefined' ? window : this;`,
      globals: {
        "grpc-libp2p-client": "GrpcLibp2pClient",
      },
      inlineDynamicImports: true,
      exports: "auto",
    },
    external: ["grpc-libp2p-client"],
    onwarn,
    plugins: [
      // UMD需要inject插件提供process和buffer
      inject({
        process: ["process", "process"],
        Buffer: ["buffer", "Buffer"],
      }),
      dedupeUmd(),
      resolve({
        ...getResolveConfig(true),
        dedupe: [], // UMD 由 dedupeUmd 按版本合并，保留 uint8arrays 5 和 6。
        paths: ["node_modules", "../"],
      }),
      commonjs(getCommonJSConfig()),
      typescript({
        tsconfig: "./tsconfig.json",
        declaration: false,
        declarationMap: false,
        outDir: "dist",
        sourceMap: true, // ✅ 确保 TS 编译生成 Map
      }),
      ...basePlugins,
      umdCompressionPlugin, // ✅ 只在 UMD/Min 版本保留强压缩
      copyServiceWorkerPlugin,
    ],
  },

  // ESM格式 - 优化的代码拆分
  // ⚠️ 变更：开启 SourceMap，关闭压缩
  {
    input: "lib/index.ts",
    output: {
      dir: "dist/esm",
      format: "es",
      sourcemap: true, // ✅ 开启 Source Map
      sourcemapPathTransform: (relativeSourcePath) => {
        return relativeSourcePath;
      },
      chunkFileNames: "chunks/[name]-[hash].js",
      entryFileNames: "index.js",
      // 🔧 优化的手动拆分策略
      manualChunks,
      exports: "auto",
    },
    external,
    plugins: [
      resolve(getResolveConfig(true)),
      commonjs(getCommonJSConfig()),
      typescript({
        tsconfig: "./tsconfig.json",
        declaration: false,
        declarationMap: false,
        outDir: "dist/esm",
        sourceMap: true, // ✅ 确保 TS 编译生成 Map
      }),
      ...basePlugins,
      // compressionPlugin, // ❌ ESM 版本不压缩，方便调试
    ],
    onwarn,
  },

  // CJS格式 - 单文件
  // ⚠️ 变更：开启 SourceMap，关闭压缩
  {
    input: "lib/index.ts",
    output: {
      dir: "dist/cjs",
      format: "cjs",
      sourcemap: true, // ✅ 开启 Source Map
      entryFileNames: "[name].cjs", // 使用 .cjs 扩展名
      chunkFileNames: "[name]-[hash].cjs", // chunk 文件也使用 .cjs
      manualChunks,
      exports: "auto",
    },
    external,
    plugins: [
      // CJS需要inject插件提供process和buffer
      inject({
        process: ["process", "process"],
        Buffer: ["buffer", "Buffer"],
      }),
      resolve(getResolveConfig(true)),
      commonjs(getCommonJSConfig()),
      typescript({
        tsconfig: "./tsconfig.json",
        declaration: false,
        declarationMap: false,
        outDir: "dist/cjs",
        sourceMap: true, // ✅ 确保 TS 编译生成 Map
      }),
      ...basePlugins,
      // compressionPlugin, // ❌ CJS 版本不压缩
    ],
    onwarn,
  },

  // 类型定义文件
  {
    input: "lib/index.ts",
    output: {
      file: pkg.types,
      format: "es",
      inlineDynamicImports: true,
    },
    external,
    onwarn,
    plugins: [
      dts({
        tsconfig: "./tsconfig.json",
      }),
    ],
  },
];
