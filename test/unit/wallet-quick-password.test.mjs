import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const path = new URL('../../lib/implements/wallet/manager.ts', import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'WalletManager');
const code = ts.transpileModule(declaration.getText(source).replace('export class', 'class'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;
const Manager = new Function('walletUrl', 'appOrigin', 'appUrl', 'shouldReturnUserInfo', 'walletConnectTimeout', 'WalletError', 'walletOrigin', `${code}; return WalletManager;`)(
  'https://wallet.example', 'https://dapp.example', 'https://dapp.example/app', false, 300000, Error, 'https://wallet.example',
);

for (const needQuickPassword of [undefined, true, false]) {
  test(`per-call options preserve quick-password policy ${needQuickPassword}`, async () => {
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
    await manager.openConnect({}, { needQuickPassword });
    assert.deepEqual(messages.map(message => message.type), ['init', 'connect']);
    assert.equal(messages[0].data.needQuickPassword, undefined);
    assert.equal(messages[0].data.loginMethod, undefined);
    assert.equal(messages[1].data.needQuickPassword, expected);
  });
}

test('disabled quick password rejects saved-login restoration before contacting an older bridge', async () => {
  const manager = new Manager({ appInfo: {} });
  manager.initCommChannel = () => assert.fail('must not restore a cached login');
  await assert.rejects(manager.getLoginInfo({ needQuickPassword: false }), /重新登录/);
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

test('WeChat callback rebuilds the bridge channel while a connection is pending', async () => {
  const manager = new Manager({ appInfo: {} });
  manager.openConnectPromise = Promise.resolve();
  let rebuilds = 0;
  const posted = [];
  manager.initCommChannel = async () => { rebuilds++; manager.channelPort2 = { id: 'fresh-port' }; };
  manager.walletWindow = { postMessage: (...args) => posted.push(args) };
  // The class's globals include walletOrigin in the production module.
  await manager.listenFromWallet({ origin: 'https://wallet.example', data: { type: 'walletLoaded' } });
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
  assert.deepEqual(sent.map(({ needQuickPassword, loginMethod }) => ({ needQuickPassword, loginMethod })), [
    { needQuickPassword: false, loginMethod: 'phone' },
    { needQuickPassword: true, loginMethod: 'wechat' },
  ]);
  assert.deepEqual(opened.map(url => url.searchParams.get('loginMethod')), ['phone', 'wechat']);
  assert.deepEqual(opened.map(url => url.searchParams.get('needQuickPassword')), ['false', 'true']);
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
