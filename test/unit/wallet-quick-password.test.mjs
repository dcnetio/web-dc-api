import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import nacl from 'tweetnacl';

const path = new URL('../../lib/implements/wallet/manager.ts', import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'WalletManager');
const code = ts.transpileModule(declaration.getText(source).replace('export class', 'class'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;
const redirectExports = {};
const cryptoExports = {};
new Function('exports', 'require', ts.transpileModule(readFileSync(new URL('../../lib/common/wechat-handoff.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText)(cryptoExports, () => nacl);
new Function('exports', 'require', ts.transpileModule(readFileSync(new URL('../../lib/common/wechat-redirect.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText)(redirectExports, () => cryptoExports);
const Manager = new Function('walletUrl', 'appOrigin', 'appUrl', 'shouldReturnUserInfo', 'walletConnectTimeout', 'WalletError', 'walletOrigin', 'WechatRedirect', 'isIframeOpen', 'walletWindowName', 'showWechatLogin', 'walletIframeOpenFlag', `${code}; return WalletManager;`)(
  'https://wallet.example', 'https://dapp.example', 'https://dapp.example/app', false, 300000, Error, 'https://wallet.example', redirectExports.WechatRedirect, () => globalThis.__walletIframeMode ?? true, 'walletWindow', (...args) => globalThis.__showWechatLogin(...args), true,
);

test('the deferred wallet bridge shares loading and retries a failed initialization', async t => {
  const previousDocument = globalThis.document;
  t.after(() => { globalThis.document = previousDocument; });
  let current, loads = 0;
  globalThis.document = {
    getElementById: () => current,
    createElement: () => ({ style: {}, remove: () => { current = undefined; } }),
    body: { appendChild: iframe => { current = iframe; loads++; } },
  };
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.isWechatH5 = () => true;
  assert.equal(await manager.init(), true);
  assert.equal(loads, 0);
  const first = manager.init(false);
  const second = manager.init(false);
  assert.equal(loads, 1);
  const url = new URL(current.src);
  assert.equal(url.pathname, '/iframe/');
  assert.equal(url.searchParams.get('parentOrigin'), 'https://dapp.example');
  assert.equal(url.searchParams.get('bridgeVersion'), '2');
  assert.equal(url.searchParams.has('bridgeRetry'), false);
  current.onerror();
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(current, undefined);
  manager.initConfig = async () => true;
  const retry = manager.init(false);
  current.onload();
  assert.equal(await retry, true);
  assert.equal(loads, 2);
});

test('WeChat H5 opens the wallet with phone login only after choosing other methods', async t => {
  t.after(() => { delete globalThis.__showWechatLogin; });
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.isWechatH5 = () => true;
  let choose;
  const opened = [];
  const messages = [];
  globalThis.__showWechatLogin = () => new Promise(resolve => { choose = resolve; });
  manager.openWalletForChannel = async options => { opened.push(options); return null; };
  manager.sendMessageToIframe = async message => {
    messages.push(message);
    return { data: { data: { message: { appAccount: 'key' } } } };
  };
  const login = manager.openConnect({}, { needQuickPassword: false });
  assert.deepEqual(opened, []);
  choose('other');
  await login;
  assert.deepEqual(opened, [{ loginMethod: 'phone', needQuickPassword: false, rememberLogin: true }]);
  assert.equal(messages[0].data.loginMethod, 'phone');
});

for (const needQuickPassword of [undefined, true, false]) {
  test(`password login preserves quick-password policy ${needQuickPassword}`, async () => {
    const manager = new Manager({ appInfo: { appId: 'app', appName: 'DApp' } });
    const expected = needQuickPassword !== false;
    assert.equal(new URL(manager.getWalletPageUrl({ needQuickPassword })).searchParams.get('needQuickPassword'), String(expected));
    const messages = [];
    manager.sendMessageToIframe = async message => {
      messages.push(message);
      return { data: { data: { message: { nftAccount: 'nft', appAccount: 'app-account' } } } };
    };
    await manager.initConfig(manager);
    manager.openWalletForChannel = async () => null;
    await manager.openConnect({}, { needQuickPassword, loginMethod: 'password' });
    assert.deepEqual(messages.map(message => message.type), ['init', 'connect']);
    assert.equal(messages[0].data.needQuickPassword, undefined);
    assert.equal(messages[0].data.loginMethod, undefined);
    assert.equal(messages[1].data.needQuickPassword, expected);
    assert.equal(messages[1].data.rememberLogin, true);
  });
}

// 微信登录、手机号验证码登录都已经有一次强验证，不再叠加本地快捷密码（双重验证）。
test('WeChat and phone login disable the local quick password regardless of the caller flag', async () => {
  for (const loginMethod of ['wechat', 'phone']) {
    for (const needQuickPassword of [undefined, true, false]) {
      const manager = new Manager({ appInfo: { appId: 'app' } });
      let opened;
      const sent = [];
      manager.openWalletForChannel = async options => { opened = options; return null; };
      manager.sendMessageToIframe = async message => {
        sent.push(message);
        return { data: { data: { message: { appAccount: 'key' } } } };
      };
      await manager.openConnect({}, { needQuickPassword, loginMethod });
      assert.equal(opened.loginMethod, loginMethod);
      assert.equal(opened.needQuickPassword, false);
      assert.equal(new URL(manager.getWalletPageUrl(opened)).searchParams.get('needQuickPassword'), 'false');
      assert.equal(sent.at(-1).data.needQuickPassword, false);
      assert.equal(sent.at(-1).data.rememberLogin, true);
    }
  }
});

test('explicit opt-out rejects restoration before contacting the bridge', async () => {
  const manager = new Manager({ appInfo: {} });
  manager.initCommChannel = () => assert.fail('must not restore a cached login');
  await assert.rejects(manager.getLoginInfo({ rememberLogin: false }), /重新登录/);
});

for (const loginMethod of [undefined, 'wechat', 'phone', 'password']) {
  test(`DApp login method ${loginMethod} travels through URL and connect only`, async () => {
    const manager = new Manager({ appInfo: { appId: 'app' } });
    const url = new URL(manager.getWalletPageUrl({ loginMethod }));
    assert.equal(url.searchParams.get('loginMethod'), loginMethod || 'wechat');
    assert.equal(url.searchParams.get('appId'), 'app');
    const sent = [];
    manager.sendMessageToIframe = async message => {
      sent.push(message);
      return { data: { data: { message: { appAccount: 'key' } } } };
    };
    manager.openWalletForChannel = async () => null;
    await manager.initConfig(manager);
    await manager.openConnect({}, { loginMethod });
    assert.equal(sent[0].data.loginMethod, undefined);
    assert.equal(sent[1].data.loginMethod, loginMethod || 'wechat');
  });
}

test('ordinary mobile browsers default to phone in the wallet URL and connect message', async t => {
  t.mock.getter(globalThis.navigator, 'userAgent', () => 'Mozilla iPhone Mobile Safari');
  const manager = new Manager({ appInfo: { appId: 'app' } });
  const opened = [];
  const sent = [];
  manager.openWalletForChannel = async options => {
    opened.push(new URL(manager.getWalletPageUrl(options)).searchParams.get('loginMethod'));
    return null;
  };
  manager.sendMessageToIframe = async message => {
    sent.push(message.data.loginMethod);
    return { data: { data: { message: { appAccount: 'key' } } } };
  };
  await manager.openConnect();
  await manager.openConnect({}, { loginMethod: 'password' });
  assert.deepEqual(opened, ['phone', 'password']);
  assert.deepEqual(sent, ['phone', 'password']);
});

test('WeChat callback rebuilds the bridge channel while a connection is pending', async () => {
  const manager = new Manager({ appInfo: {} });
  manager.openConnectPromise = Promise.resolve();
  let rebuilds = 0;
  const posted = [];
  manager.initCommChannel = async () => { rebuilds++; manager.channelPort2 = { id: 'fresh-port' }; };
  manager.walletWindow = { postMessage: (...args) => posted.push(args) };
  // The class's globals include walletOrigin in the production module.
  await manager.listenFromWallet({ origin: 'https://wallet.example', source: manager.walletWindow, data: { type: 'walletLoaded' } });
  assert.equal(rebuilds, 1);
  assert.equal(posted.length, 1);
  assert.equal(posted[0][2][0].id, 'fresh-port');
});

test('login options do not carry over to the next call or read obsolete appInfo fields', async () => {
  const appInfo = { appId: 'app', needQuickPassword: false, loginMethod: 'password' };
  const manager = new Manager({ appInfo });
  const opened = [], sent = [];
  manager.openWalletForChannel = async options => { opened.push(new URL(manager.getWalletPageUrl(options))); return null; };
  manager.sendMessageToIframe = async message => {
    sent.push(message.data);
    return { data: { data: { message: { appAccount: 'key' } } } };
  };
  await manager.openConnect({}, { needQuickPassword: false, loginMethod: 'phone' });
  await manager.openConnect();
  // 默认登录方式在 Node 环境下是 wechat，所以第二次的快捷密码被自动关掉。
  assert.deepEqual(sent.map(({ needQuickPassword, loginMethod }) => ({ needQuickPassword, loginMethod })), [
    { needQuickPassword: false, loginMethod: 'phone' },
    { needQuickPassword: false, loginMethod: 'wechat' },
  ]);
  assert.deepEqual(opened.map(url => url.searchParams.get('loginMethod')), ['phone', 'wechat']);
  assert.deepEqual(opened.map(url => url.searchParams.get('needQuickPassword')), ['false', 'false']);
  assert.deepEqual(appInfo, { appId: 'app', needQuickPassword: false, loginMethod: 'password' });
});

test('an in-progress login snapshots its options and rejects a conflicting concurrent call', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  let ready;
  const opened = new Promise(resolve => { ready = resolve; });
  let calls = 0;
  manager.openWalletForChannel = async () => { calls++; await opened; return null; };
  const sent = [];
  manager.sendMessageToIframe = async message => {
    sent.push(message.data);
    return { data: { data: { message: { appAccount: 'key' } } } };
  };
  const options = { needQuickPassword: false, loginMethod: 'phone' };
  const first = manager.openConnect({}, options);
  const same = manager.openConnect({}, { ...options });
  options.needQuickPassword = true;
  options.loginMethod = 'password';
  await assert.rejects(manager.openConnect({}, options), /已有登录请求/);
  ready();
  await Promise.all([first, same]);
  assert.equal(calls, 1);
  assert.equal(sent[0].needQuickPassword, false);
  assert.equal(sent[0].loginMethod, 'phone');
});

test('getLoginInfo never falls back to a saved account for an unclaimed WeChat return', async t => {
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  const href = 'https://dapp.example/?dc_wechat_state=' + 'b'.repeat(64) + '&dc_wechat_code=once';
  globalThis.window = { location: { href }, sessionStorage: { getItem: () => null } };
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.readRememberedLogin = () => assert.fail('must not recover a different account');
  manager.openConnect = () => assert.fail('must not exchange an unclaimed callback');
  await assert.rejects(manager.getLoginInfo(), /微信.*重新登录/);
  assert.equal(window.location.href, href);
});

test('getLoginInfo defaults older WeChat callbacks to remembered login without a quick password', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  let callback = { code: 'once', state: 'a'.repeat(64), options: { needQuickPassword: false, loginMethod: 'wechat' } };
  manager.wechatRedirect = {
    hasCallback: () => !!callback, resume: () => callback, clear: () => { callback = null; },
  };
  let opened;
  manager.openWalletForChannel = async (options, callback) => { opened = new URL(manager.getWalletPageUrl(options, callback)); return null; };
  const messages = [];
  manager.sendMessageToIframe = async message => {
    messages.push(message);
    return { data: { data: { message: { appAccount: 'key' } } } };
  };
  await manager.getLoginInfo();
  assert.equal(opened.pathname, '/login');
  assert.equal(opened.searchParams.get('code'), 'once');
  assert.equal(opened.searchParams.get('needQuickPassword'), 'false');
  assert.deepEqual(messages.map(m => m.type), ['connect']);
  assert.equal(messages[0].data.needQuickPassword, false);
  assert.equal(messages[0].data.rememberLogin, true);
  assert.equal(callback, null);
  assert.equal(manager.getWalletPageUrl().includes('code='), false);
});

test('top-level authorization accepts only the active wallet iframe and application', async t => {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  t.after(() => { globalThis.window = oldWindow; globalThis.document = oldDocument; });
  const source = {}, navigated = [], replies = [];
  globalThis.window = { location: { href: 'https://dapp.example/app', assign: url => navigated.push(url) } };
  globalThis.document = { getElementById: () => ({ contentWindow: source }) };
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openConnectPromise = Promise.resolve();
  manager.openConnectOptions = { needQuickPassword: false, loginMethod: 'wechat' };
  const begins = [];
  manager.wechatRedirect = { hasDeparted: () => false, begin: (...args) => { begins.push(args); return new URL('https://wallet.example/redirect?wechatRedirect=1'); } };
  const event = { origin: 'https://wallet.example', source,
    data: { type: 'wechatOAuthRedirect', data: { appId: 'app', authorizationUrl: 'auth', authorizationId: 'state' } },
    ports: [{ postMessage: value => replies.push(value), close() {} }],
  };
  await manager.listenFromWallet({ ...event, origin: 'https://evil.example' });
  await manager.listenFromWallet({ ...event, source: {} });
  await manager.listenFromWallet({ ...event, data: { ...event.data, data: { ...event.data.data, appId: 'wrong-app' } } });
  assert.equal(begins.length, 0);
  await manager.listenFromWallet(event);
  assert.equal(begins.length, 1);
  assert.equal(begins[0][2].needQuickPassword, false);
  assert.deepEqual(replies, [{ success: true }]);
  assert.equal(navigated.length, 1);
});

test('wallet login tracks app metadata set after SDK initialization', async () => {
  const context = { appInfo: { appId: '' } };
  const manager = new Manager(context);
  context.appInfo = { appId: 'later-app' };
  assert.equal(new URL(manager.getWalletPageUrl()).searchParams.get('appId'), 'later-app');
  manager.resolveLoginOptions();
  assert.equal(manager.wechatAppId, 'later-app');
});

test('browser Back cannot restore a stuck authorization spinner from bfcache', t => {
  const old = globalThis.window;
  t.after(() => { globalThis.window = old; });
  let pageshow, reloads = 0;
  globalThis.window = {
    location: { href: 'https://dapp.example/', reload: () => reloads++ },
    addEventListener(type, handler) { if (type === 'pageshow') pageshow = handler; },
  };
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.wechatRedirect = { hasDeparted: () => true };
  pageshow({ persisted: false });
  assert.equal(reloads, 0);
  pageshow({ persisted: true });
  assert.equal(reloads, 1);
});

test('signing and renewal URLs cannot consume or carry a pending WeChat callback', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.wechatRedirect = {
    resume: () => assert.fail('non-login operations must not consume OAuth'),
  };
  // Both signing and renewal use this common URL builder.
  const url = new URL(manager.getWalletPageUrl({ loginMethod: 'password' }));
  assert.equal(url.pathname, '/home');
  assert.equal(url.searchParams.has('code'), false);
  assert.equal(url.searchParams.has('state'), false);
  assert.equal(url.searchParams.get('loginMethod'), 'password');
});

test('wallet-open failure rejects the login and releases its lock for a later operation', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openWalletForChannel = async () => { throw new Error('window cannot open'); };
  await assert.rejects(manager.openConnect(), /window cannot open|openConnect error/);
  assert.equal(manager.openConnectPromise, null);
  assert.equal(manager.openConnectOptions, null);
  manager.openWalletForChannel = async () => null;
  manager.sendMessageToIframe = async () => ({ data: { data: { message: { appAccount: 'key' } } } });
  assert.equal((await manager.openConnect({}, { loginMethod: 'password' })).appAccount, 'key');
});

test('cached-login retrieval retains the bridge-only path without an OAuth callback', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openConnect = () => assert.fail('must not open an interactive login');
  manager.initCommChannel = async () => {};
  manager.sendMessageToIframe = async message => {
    assert.equal(message.type, 'getLoginInfo');
    assert.deepEqual(message.data, { needQuickPassword: false, rememberLogin: true });
    return { data: { data: { message: { appAccount: 'cached' } } } };
  };
  assert.equal((await manager.getLoginInfo()).appAccount, 'cached');
  assert.equal((await manager.getLoginInfo({ needQuickPassword: false })).appAccount, 'cached');
});

for (const operation of ['signMessage', 'signEIP712Message', 'renewStorage']) {
  test(`${operation} keeps the ordinary popup URL even with pending OAuth`, async t => {
    const old = globalThis.window, oldMode = globalThis.__walletIframeMode;
    t.after(() => { globalThis.window = old; globalThis.__walletIframeMode = oldMode; });
    globalThis.__walletIframeMode = false;
    const opened = [], posted = [];
    globalThis.window = {
      location: { href: 'https://dapp.example/app' },
      open(url, name) { opened.push({ url: new URL(url), name }); return { postMessage: message => posted.push(message) }; },
    };
    const manager = new Manager({ appInfo: { appId: 'app' } });
    manager.wechatRedirect = { resume: () => assert.fail('other operations must not consume the OAuth code') };
    manager.initCommChannel = async () => {};
    const sent = [];
    manager.sendMessageToIframe = async message => {
      sent.push(message);
      return { data: { data: { message: { signature: 'signed' } } } };
    };
    if (operation === 'renewStorage') {
      assert.equal(await manager.openWalletAndSend({ type: 'renewStorage' }), true);
      assert.equal(posted[0].type, 'renewStorage');
    } else {
      assert.equal((await manager[operation]({ message: 'test' })).signature, 'signed');
      assert.equal(sent[0].type, operation);
    }
    assert.equal(opened.length, 1);
    assert.equal(opened[0].name, 'walletWindow');
    assert.equal(opened[0].url.pathname, '/home');
    assert.equal(opened[0].url.searchParams.has('code'), false);
    assert.equal(opened[0].url.searchParams.has('state'), false);
  });
}

test('duplicate walletLoaded messages rebuild exactly one channel and ignore unrelated windows', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  let release, rebuilds = 0;
  const ready = new Promise(resolve => { release = resolve; });
  const posts = [];
  manager.walletWindow = { postMessage: (...args) => posts.push(args) };
  manager.openConnectPromise = Promise.resolve();
  manager.initCommChannel = async () => {
    rebuilds++;
    await ready;
    manager.channelPort2 = { id: 'one-channel' };
  };
  const event = { origin: 'https://wallet.example', source: manager.walletWindow, data: { type: 'walletLoaded' } };
  await manager.listenFromWallet({ ...event, source: {} });
  assert.equal(rebuilds, 0);
  const first = manager.listenFromWallet(event), duplicate = manager.listenFromWallet(event);
  assert.equal(rebuilds, 1);
  release();
  await Promise.all([first, duplicate]);
  assert.equal(posts.length, 1);
  assert.equal(manager.walletChannelSetup, null);
});

test('failed top-level navigation reports failure, removes pending state and permits retry', async t => {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  t.after(() => { globalThis.window = oldWindow; globalThis.document = oldDocument; });
  const state = 'a'.repeat(64), records = new Map(), replies = [];
  const source = {};
  let blocked = true, navigations = 0;
  globalThis.window = {
    location: { href: 'https://dapp.example/app', assign() { if (blocked) throw new Error('navigation blocked'); navigations++; } },
    sessionStorage: { getItem: key => records.get(key), setItem: (key, value) => records.set(key, value), removeItem: key => records.delete(key) },
  };
  globalThis.document = { getElementById: () => ({ contentWindow: source }) };
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openConnectPromise = Promise.resolve();
  manager.openConnectOptions = { needQuickPassword: false, loginMethod: 'wechat' };
  const authorizationUrl = 'https://open.weixin.qq.com/connect/oauth2/authorize?' + new URLSearchParams({
    appid: 'wx', redirect_uri: 'https://wallet.example/redirect', state, scope: 'snsapi_userinfo', response_type: 'code',
  });
  const event = { origin: 'https://wallet.example', source,
    data: { type: 'wechatOAuthRedirect', data: { appId: 'app', authorizationUrl, authorizationId: state } },
    ports: [{ postMessage: reply => replies.push(reply), close() {} }],
  };
  await manager.listenFromWallet(event);
  assert.deepEqual(replies, [{ success: false, message: 'navigation blocked' }]);
  assert.equal(records.size, 0);
  assert.equal(manager.wechatRedirect.hasDeparted(), false);
  blocked = false;
  await manager.listenFromWallet(event);
  assert.equal(replies.at(-1).success, true);
  assert.equal(navigations, 1);
  await manager.listenFromWallet(event);
  assert.equal(replies.at(-1).success, false);
  assert.equal(navigations, 1);
  assert.equal(records.size, 1);
});

test('failed wallet channel setup releases duplicate notifications and allows a later retry', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  let release, attempts = 0;
  const ready = new Promise(resolve => { release = resolve; });
  const posts = [];
  manager.walletWindow = { postMessage: (...args) => posts.push(args) };
  manager.openConnectPromise = Promise.resolve();
  manager.initCommChannel = async () => {
    attempts++;
    if (attempts === 1) { await ready; throw new Error('bridge unavailable'); }
    manager.channelPort2 = { id: 'retry-port' };
  };
  const event = { origin: 'https://wallet.example', source: manager.walletWindow, data: { type: 'walletLoaded' } };
  const first = manager.listenFromWallet(event), duplicate = manager.listenFromWallet(event);
  release();
  await Promise.all([first, duplicate]);
  assert.equal(manager.walletChannelSetup, null);
  await manager.listenFromWallet(event);
  assert.equal(attempts, 2);
  assert.equal(posts.length, 1);
});

test('rememberLogin is independent of the quick password and part of the connect lock', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  const sent = [];
  manager.initCommChannel = async () => {};
  manager.openWalletForChannel = async () => null;
  manager.sendMessageToIframe = async message => {
    sent.push(message);
    return { data: { data: { success: true, message: { appAccount: 'public' } } } };
  };
  const login = manager.openConnect({}, { loginMethod: 'wechat', rememberLogin: true });
  await Promise.all([
    assert.rejects(manager.openConnect({}, { loginMethod: 'wechat', rememberLogin: false }), /其他登录选项/),
    assert.rejects(manager.openConnect({}, { loginMethod: 'wechat', rememberLogin: true, requireEvmAddress: true }), /其他登录选项/),
  ]);
  await login;
  assert.equal(sent[0].data.needQuickPassword, false);
  assert.equal(sent[0].data.rememberLogin, true);
  await manager.getLoginInfo({ needQuickPassword: false, rememberLogin: true });
  assert.equal(sent[1].type, 'getLoginInfo');
  assert.equal(sent[1].data.rememberLogin, true);
  await assert.rejects(manager.getLoginInfo({ needQuickPassword: true, rememberLogin: false }), /重新登录/);
  await manager.setRememberLogin(false);
  assert.deepEqual(sent[2], { type: 'setRememberLogin', data: { enabled: false } });
});

test('fresh OAuth completes even if rememberLogin was disabled during navigation', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.wechatRedirect = {
    resume: () => ({ options: { loginMethod: 'wechat', needQuickPassword: false, rememberLogin: true } }),
    hasCallback: () => true, clear() {},
  };
  manager.openWalletForChannel = async () => null;
  manager.sendMessageToIframe = async message => {
    assert.equal(message.type, 'connect');
    assert.equal(message.data.rememberLogin, false);
    assert.equal(message.data.needQuickPassword, false);
    return { data: { data: { message: { appAccount: 'public' } } } };
  };
  await manager.getLoginInfo({ rememberLogin: false });
});

test('exit waits for the loaded bridge even when a local key exists', async () => {
  const context = { appInfo: { appId: 'app' }, privateKey: {}, publicKey: {} };
  const manager = new Manager(context);
  manager.iframeLoaded = true;
  let sent = false;
  manager.sendMessageToIframe = async message => {
    assert.equal(message.type, 'exit');
    sent = true;
    return { data: { data: { success: true } } };
  };
  assert.equal(await manager.exitLogin(), true);
  assert.equal(sent, true);
  assert.equal(context.privateKey, undefined);
  assert.equal(context.publicKey, undefined);
});

test('only the latest opted-in wallet login can be confirmed once', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openWalletForChannel = async () => null;
  const saves = [];
  manager.sendMessageToIframe = async message => {
    if (message.type === 'connect') return { data: { data: { message: {
      appAccount: Uint8Array.of(1,2), loginRemembered: false,
    } } } };
    saves.push(message.data);
    return { data: { data: { success: true } } };
  };
  const start = rememberLogin => manager.openConnect({}, { loginMethod: 'wechat', rememberLogin });
  const first = await start(true);
  const disabled = await start(false);
  await manager.confirmWalletLogin(first);
  await manager.confirmWalletLogin(disabled);
  assert.equal(saves.length, 0);
  const latest = await manager.openConnect();
  await manager.confirmWalletLogin(latest);
  await manager.confirmWalletLogin(latest);
  assert.equal(latest.loginRemembered, true);
  assert.deepEqual(saves, [{ enabled: true, appAccount: latest.appAccount }]);
});

test('late confirmations cannot change the preference after a newer login, rollback or exit', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openWalletForChannel = async () => null;
  manager.sendMessageToIframe = async ({ data }) => ({ data: { data: { success: true, message: {
    appAccount: 'key', loginMethod: data?.loginMethod, loginRemembered: false,
  } } } });
  const login = loginMethod => manager.openConnect({}, { loginMethod, rememberLogin: false });
  const previous = await login('password');
  const current = await login('wechat');
  await manager.confirmWalletLogin(current);
  await manager.confirmWalletLogin(previous);
  assert.notEqual(manager.resolveLoginOptions().loginMethod, 'password');
  const cancelled = await login('password');
  await manager.rollbackWalletLogin(cancelled);
  await manager.confirmWalletLogin(cancelled);
  assert.notEqual(manager.resolveLoginOptions().loginMethod, 'password');
  const expired = await login('password');
  await manager.exitLogin();
  await manager.confirmWalletLogin(expired);
  assert.notEqual(manager.resolveLoginOptions().loginMethod, 'password');
});

test('a late cached response cannot replace or disconnect a manual wallet login', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  const restore = Promise.withResolvers();
  const manual = Promise.withResolvers();
  const port = {};
  manager.readRememberedLogin = () => restore.promise;
  manager.openWalletForChannel = async () => { manager.channelPort2 = port; return null; };
  manager.sendMessageToIframe = () => manual.promise;
  const previous = manager.getLoginInfo();
  const latest = manager.openConnect({}, { loginMethod: 'phone' });
  await assert.rejects(manager.getLoginInfo(), /已有登录请求/);
  restore.resolve({ success: true, message: { appAccount: 'old', loginMethod: 'password' } });
  await assert.rejects(previous, /登录状态已变更/);
  assert.equal(manager.channelPort2, port);
  manual.resolve({ data: { data: { success: true, message: { appAccount: 'new', loginMethod: 'phone' } } } });
  assert.equal((await latest).loginMethod, 'phone');
});

test('both login paths discard unsupported login methods from a bridge', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openWalletForChannel = async () => null;
  manager.initCommChannel = async () => {};
  manager.sendMessageToIframe = async () => ({ data: { data: { success: true, message: {
    appAccount: 'key', loginMethod: 'ed25519', ethAccount: '0x' + 'ab'.repeat(20),
  } } } });
  assert.equal((await manager.openConnect({}, { loginMethod: 'password' })).loginMethod, undefined);
  assert.equal((await manager.getLoginInfo()).loginMethod, undefined);
});

test('default rememberLogin does not override a WeChat opt-out at departure', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.wechatRedirect = {
    resume: () => ({ options: { loginMethod: 'wechat', needQuickPassword: false, rememberLogin: false } }),
    hasCallback: () => true, clear() {},
  };
  manager.openWalletForChannel = async () => null;
  manager.sendMessageToIframe = async message => {
    assert.equal(message.type, 'connect');
    assert.equal(message.data.rememberLogin, false);
    assert.equal(message.data.needQuickPassword, false);
    return { data: { data: { message: { appAccount: 'public', loginRemembered: false } } } };
  };
  const result = await manager.getLoginInfo();
  await manager.confirmWalletLogin(result);
  assert.equal(result.loginRemembered, false);
});

test('only the current H5 callback can show the hidden wallet for interaction', async t => {
  const previous = globalThis.document;
  t.after(() => { globalThis.document = previous; });
  const manager = new Manager({ appInfo: { appId: 'app' } });
  const state = 'a'.repeat(64);
  const src = manager.getWalletPageUrl({ needQuickPassword: false }, { state, code: 'once', dappInitiated: true });
  assert.equal(manager.hideWalletOnLoad(src), true);
  assert.equal(manager.hideWalletOnLoad(manager.getWalletPageUrl()), false);
  const frame = { src, style: { display: 'none' }, contentWindow: {} };
  globalThis.document = { getElementById: () => frame };
  const data = { type: 'wechatInteractionRequired', appId: 'app', state };
  const event = { origin: 'https://wallet.example', source: frame.contentWindow, data };
  await manager.listenFromWallet(event);
  manager.openConnectPromise = Promise.resolve();
  await manager.listenFromWallet({ ...event, origin: 'https://other.example' });
  await manager.listenFromWallet({ ...event, source: {} });
  await manager.listenFromWallet({ ...event, data: { ...data, appId: 'other' } });
  await manager.listenFromWallet({ ...event, data: { ...data, state: 'b'.repeat(64) } });
  assert.equal(frame.style.display, 'none');
  await manager.listenFromWallet(event);
  assert.equal(frame.style.display, 'block');
});

test('desktop QR only toggles the current DApp wallet during an active connection', async t => {
  const previous = globalThis.document;
  t.after(() => { globalThis.document = previous; });
  const manager = new Manager({ appInfo: { appId: 'app' } });
  const options = { loginMethod: 'wechat', needQuickPassword: false };
  const src = manager.getWalletPageUrl(options);
  const frame = { src, style: { display: 'block' }, contentWindow: {} };
  globalThis.document = { getElementById: () => frame };
  const data = { type: 'wechatQrProcessing', appId: 'app', processing: true };
  const event = { origin: 'https://wallet.example', source: frame.contentWindow, data };
  manager.openConnectOptions = options;
  await manager.listenFromWallet(event);
  manager.openConnectPromise = Promise.resolve();
  for (const invalid of [
    { ...event, origin: 'https://other.example' }, { ...event, source: {} },
    { ...event, data: { ...data, appId: 'other' } }, { ...event, data: { ...data, processing: 'true' } },
  ]) await manager.listenFromWallet(invalid);
  frame.src = manager.getWalletPageUrl(options, { state: 's', code: 'once', dappInitiated: true });
  await manager.listenFromWallet(event);
  frame.src = src;
  manager.openConnectOptions = { ...options, needQuickPassword: true };
  await manager.listenFromWallet(event);
  assert.equal(frame.style.display, 'block');
  manager.openConnectOptions = options;
  await manager.listenFromWallet(event);
  assert.equal(frame.style.display, 'none');
  await manager.listenFromWallet({ ...event, data: { ...data, processing: false } });
  assert.equal(frame.style.display, 'block');
  assert.equal(frame.src, src);
});

test('a verified wallet login needs no second save and only its own failure can revoke it', async () => {
  const manager = new Manager({ appInfo: { appId: 'app' } });
  manager.openWalletForChannel = async () => null;
  const sent = [];
  manager.sendMessageToIframe = async message => {
    sent.push(message);
    return { data: { data: { success: true, message: { appAccount: Uint8Array.of(1), loginRemembered: true } } } };
  };
  const first = await manager.openConnect();
  await manager.confirmWalletLogin(first);
  await manager.rollbackWalletLogin(first);
  assert.deepEqual(sent.map(m => m.type), ['connect']);
  const second = await manager.openConnect();
  await manager.rollbackWalletLogin(first);
  await manager.rollbackWalletLogin(second);
  assert.deepEqual(sent.at(-1), { type: 'setRememberLogin', data: { enabled: false } });
  assert.equal(second.loginRemembered, false);
});

test('storage key is created only for remembered logins, isolated per app and erased on exit', t => {
  const previous = globalThis.localStorage, records = new Map();
  t.after(() => { globalThis.localStorage = previous; });
  globalThis.localStorage = { getItem: name => records.get(name), setItem: (name, content) => records.set(name, content), removeItem: name => records.delete(name) };
  const first = new Manager({ appInfo: { appId: 'app' } });
  const second = new Manager({ appInfo: { appId: 'other' } });
  const read = { type: 'getLoginInfo', data: { rememberLogin: true } };
  const save = { type: 'connect', data: { rememberLogin: true } };
  assert.equal(first.loginStorageKey(read), undefined);
  const key = first.loginStorageKey(save);
  assert.equal(key.length, 32);
  assert.deepEqual(first.loginStorageKey(read), key);
  assert.notDeepEqual(second.loginStorageKey(save), key);
  first.loginStorageKey({ type: 'exit' });
  assert.equal(first.loginStorageKey(read), undefined);
  assert.equal(second.loginStorageKey(read).length, 32);
  second.loginStorageKey({ type: 'setRememberLogin', data: { enabled: false } });
  assert.equal(records.size, 0);
});

for (const staleAgain of [false, true]) {
  test('stale bridge reloads once and retries only encrypted restoration, stale again=' + staleAgain, async t => {
    const previous = globalThis.document, previousStorage = globalThis.localStorage;
    const records = new Map();
    globalThis.localStorage = {
      getItem: key => records.get(key),
      setItem: (key, value) => records.set(key, value),
    };
    t.after(() => { globalThis.document = previous; globalThis.localStorage = previousStorage; });
    const urls = [];
    let frame;
    globalThis.document = {
      getElementById: () => frame,
      createElement: () => ({ style: {}, remove() { frame = null; } }),
      body: { appendChild(item) {
        frame = item;
        urls.push(new URL(item.src));
        queueMicrotask(() => item.onload());
      } },
    };
    const manager = new Manager({ appInfo: { appId: 'app' } });
    manager.initConfig = async () => true;
    manager.initCommChannel = async () => { await manager.init(false); };
    manager.openConnect = () => assert.fail('no interactive retry');
    manager.sendMessageToIframe = async request => {
      assert.deepEqual(request, { type: 'getLoginInfo', data: { needQuickPassword: false, rememberLogin: true } });
      const data = staleAgain || urls.length === 1
        ? { success: false, message: 'fresh account login required' }
        : { success: true, message: { appAccount: 'restored' } };
      return { data: { data } };
    };
    if (staleAgain) {
      await assert.rejects(manager.getLoginInfo(), /fresh account login required/);
    } else {
      assert.equal((await manager.getLoginInfo()).appAccount, 'restored');
    }
    assert.equal(urls.length, 2);
    assert.equal(urls[0].searchParams.has('bridgeRetry'), false);
    assert.ok(urls[1].searchParams.get('bridgeRetry'));
    assert.equal(urls[1].searchParams.get('parentOrigin'), 'https://dapp.example');
    // A WeChat redirect creates a new SDK instance and must retain only a working URL.
    frame = null;
    const afterRedirect = new Manager({ appInfo: { appId: 'app' } });
    afterRedirect.initConfig = async () => true;
    await afterRedirect.init(false);
    assert.equal(urls[2].href, urls[staleAgain ? 0 : 1].href);
  });
}

test('missing or inaccessible sessions never trigger a bridge reload', async () => {
  for (const reason of ['not logined', 'stored login information is invalid']) {
    const manager = new Manager({ appInfo: { appId: 'app' } });
    let attempts = 0;
    manager.initCommChannel = async () => { attempts++; };
    manager.sendMessageToIframe = async () => ({ data: { data: { success: false, message: reason } } });
    await assert.rejects(manager.getLoginInfo(), new RegExp(reason));
    assert.equal(attempts, 1);
  }
});

test('password login after switching tabs survives exit and takes priority over the H5 WeChat dialog', async t => {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
    delete globalThis.__showWechatLogin;
  });
  const options = { needQuickPassword: false, rememberLogin: false };
  const urls = [];
  let account = { appAccount: 'app-key', loginMethod: 'password', signatureType: 'ed25519', ethAccount: '0x' + 'ab'.repeat(20) };
  function create(appId = 'app') {
    const manager = new Manager({ appInfo: { appId } });
    manager.openWalletForChannel = async opts => {
      urls.push(new URL(manager.getWalletPageUrl(opts)).searchParams);
      return null;
    };
    manager.sendMessageToIframe = async message => ({ data: { data: message.type === 'exit' ? { success: true } : { message: account } } });
    return manager;
  }
  const first = create();
  await first.confirmWalletLogin(await first.openConnect({}, first.resolveLoginOptions(options)));
  assert.equal(urls[0].get('loginMethod'), 'wechat');
  assert.equal(urls[0].has('method'), false);
  await first.exitLogin();
  assert.deepEqual([...storage.values()], ['1']);

  const returning = create();
  returning.isWechatH5 = () => true;
  globalThis.__showWechatLogin = () => assert.fail('unexpected WeChat dialog');
  await returning.confirmWalletLogin({ appAccount: 'app-key' });
  const resolved = returning.resolveLoginOptions(options);
  assert.equal(resolved.rememberLogin, false);
  await returning.openConnect({}, resolved);
  assert.equal(urls[1].get('loginMethod'), 'password');
  assert.equal(urls[1].get('needQuickPassword'), 'true');
  assert.notEqual(create('other').resolveLoginOptions(options).loginMethod, 'password');
  assert.equal(returning.resolveLoginOptions({ loginMethod: 'password', ...options }).needQuickPassword, false);
  assert.equal(returning.effectiveLoginOptions(options, { loginMethod: 'wechat' }).loginMethod, 'wechat');
  for (const loginMethod of ['phone', 'wechat']) {
    const explicit = returning.resolveLoginOptions({ loginMethod });
    assert.equal(new URL(returning.getWalletPageUrl(explicit)).searchParams.get('method'), loginMethod);
  }

  account = { appAccount: 'phone-key', ethAccount: '0x' + 'ab'.repeat(20), loginMethod: 'phone', signatureType: 'ed25519', accountInfo: { account: 'phone' } };
  await returning.confirmWalletLogin(await returning.openConnect({}, resolved));
  assert.equal(storage.size, 0);
  assert.notEqual(create().resolveLoginOptions(options).loginMethod, 'password');
});

for (const blocked of [false, true]) {
  test(`restored password login survives exit without accountInfo (storage blocked=${blocked})`, async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const storage = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() {
      if (blocked) throw new Error('storage unavailable');
      return {
        getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key),
      };
    } });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else delete globalThis.localStorage;
    });
    const manager = new Manager({ appInfo: { appId: 'restored' } });
    let loginMethod;
    const ethAccount = '0x' + 'ab'.repeat(20);
    manager.readRememberedLogin = async () => ({ success: true, message: {
      appAccount: 'key', ethAccount, loginMethod, signatureType: 'ed25519',
    } });
    manager.sendMessageToIframe = async () => ({ data: { data: { success: true } } });
    const restore = async method => {
      loginMethod = method;
      await manager.confirmWalletLogin(await manager.getLoginInfo());
      return manager.resolveLoginOptions().loginMethod;
    };
    assert.notEqual(await restore(undefined), 'password');
    assert.equal(await restore('password'), 'password');
    assert.equal(await restore(undefined), 'password');
    assert.equal(await restore('invalid'), 'password');
    await manager.exitLogin();
    assert.equal(manager.resolveLoginOptions({ needQuickPassword: false }).loginMethod, 'password');
    assert.equal(manager.resolveLoginOptions({ loginMethod: 'phone' }).loginMethod, 'phone');
    assert.notEqual(await restore('wechat'), 'password');
    assert.equal(await restore('password'), 'password');
    assert.notEqual(await restore('phone'), 'password');
  });
}
