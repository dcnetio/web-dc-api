import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Run the real auth methods, replacing key derivation and network boundaries.
const file = new URL('../../lib/modules/auth-module.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(s => ts.isClassDeclaration(s) && s.name?.text === 'AuthModule');
const code = ts.transpileModule(declaration.getText(source).replace('export class', 'class'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;

const subscriptionCode = ts.transpileModule(readFileSync(new URL('../../lib/common/storage-subscription.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
const subscriptionExports = {};
new Function('exports', subscriptionCode)(subscriptionExports);

const walletExports = {};
for (const file of ['wallet-address', 'error']) {
  const src = readFileSync(new URL(`../../lib/common/${file}.ts`, import.meta.url), 'utf8');
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
  new Function('exports', js)(walletExports);
}

function setup(failure) {
  const state = { resources: [], warnings: [], maintenance: 0, expireNumber: 100, blockHeight: 100, tokens: 0, registrations: 0, renewals: 0 };
  const publicKey = { raw: new Uint8Array([1]), string: () => 'app-public', toString: () => '01' };
  const key = { publicKey, sign: () => new Uint8Array() };
  const account = { nftAccount: 'test-nft', appAccount: publicKey.raw };
  const failureError = new Error(failure === 'space' ? 'no userdata in peer' : `${failure} failed`);
  state.storage = new Map();
  const dependencies = {
    localStorage: {
      getItem: key => state.storage.get(key) ?? null,
      setItem: (key, value) => state.storage.set(key, value),
      removeItem: key => state.storage.delete(key),
    },
    ...subscriptionExports,
    ...walletExports,
    CoreModuleName: { AUTH: 'auth' },
    Ed25519PubKey: class {
      constructor() { return publicKey; }
      static edPubkeyFromStr() { return publicKey; }
    },
    CommonClient: class {
      async accountLogin() { if (failure === 'password') throw failureError; return 'test mnemonic'; }
    },
    AccountManager: class {
      async getAccountNodeAddr() { return ['backup-peer', null]; }
      async generateAppAccount(_appId, _mnemonic, options) {
        state.registrations++;
        state.registrationOptions = options;
        return failure === 'registration' ? [null, failureError] : ['key', null];
      }
    },
    KeyManager: class { async getEd25519KeyFromMnemonic() { return key; } },
    CommentManager: class {
      async getUserOffChainUsedInfo() {
        state.resources.push('usage');
        return failure === 'usage' ? [null, failureError] : [{ usedspace: 0, usedtimes: 0 }, null];
      }
      async addUserOffChainSpace() {
        state.resources.push('space');
        if (failure === 'space') throw failureError;
        return failure === 'space-result' ? [false, failureError] : [true, null];
      }
      async addUserOffChainOpTimes() {
        state.resources.push('times');
        return failure === 'times' ? [false, failureError] : [true, null];
      }
    },
    OffChainSpaceLimit: 10 * 1024 * 1024, OffChainOpTimesLimit: 1000, OffChainOpTimes: 20000,
    logger: { info() {}, warn(...args) { state.warnings.push(args); } },
    isIframeOpen: () => state.iframe === true,
    store_account: 'accounts',
    getData: async () => { state.savedReads = (state.savedReads || 0) + 1; return { value: { nftAccount: 'saved' } }; },
    updateData: () => { state.savedWrites = (state.savedWrites || 0) + 1; },
  };
  const Auth = new Function(...Object.keys(dependencies), `${code}; return AuthModule;`)(...Object.values(dependencies));
  const auth = new Auth();
  auth.context = {
    dbThreadId: 'previous-account-database',
    connectedDc: { client: {} }, AccountBackupDc: {}, appInfo: { appId: 'dclogin' },
    dcChain: {
      getUserWalletAccount: async () => 'nft-public',
      getUserInfoWithAccount: async () => {
        if (failure === 'subscription') throw failureError;
        return { expireNumber: state.expireNumber };
      },
      getBlockHeight: async () => {
        if (failure === 'height') throw failureError;
        return state.blockHeight;
      },
    },
    dcutil: { connectToUserDcPeer: async () => ({ peerAddr: 'peer' }) },
  };
  auth.assertInitialized = () => {};
  auth.walletManager = {
    hasWechatCallback: () => false,
    confirmWalletLogin: async () => { state.confirmedAfterTokens = state.tokens; },
    resolveLoginOptions: options => ({ ...(state.resumedOptions || options) }),
    openConnect: async () => { if (failure === 'wallet') throw failureError; return { ...account }; },
    getLoginInfo: async () => { if (failure === 'wallet') throw failureError; return { ...account }; },
  };
  auth.getUserToken = async () => { state.tokens++; if (failure === 'token') throw failureError; };
  auth.renewStoragePlan = async () => { state.renewals++; return [false, null]; };
  auth.getUserInfoWithAccount = async () => failure === 'lookup'
    ? [null, failureError] : [{ offchainSpace: 0, offchainOptimes: 0 }, null];
  auth.startDcPeerTokenKeepValidTask = () => { state.maintenance++; };
  state.auth = auth;
  state.failureError = failureError;
  return state;
}

const logins = {
  password: auth => auth.accountLogin('test-nft', 'password', '000000'),
  wallet: auth => auth.accountLoginWithWallet(),
  restore: auth => auth.getLoginInfo(),
};

test('getLoginInfo completes a fresh WeChat login once, including the account profile', async () => {
  const state = setup();
  const { auth } = state;
  const profile = { nftAccount: 'wechat-user' };
  let calls = 0;
  auth.walletManager.getLoginInfo = async options => {
    calls++;
    assert.equal(options.rememberLogin, false);
    return { accountInfo: profile, nftAccount: profile.nftAccount, appAccount: new Uint8Array([1]), ethAccount: '' };
  };
  const restore = () => auth.getLoginInfo({ rememberLogin: false });
  const [first, second] = await Promise.all([restore(), restore()]);
  assert.equal(first[1], null);
  assert.equal(calls, 1);
  assert.equal(first[0], second[0]);
  assert.equal(auth.context.accountInfo, profile);
  assert.equal(auth.context.userInfo, first[0]);
  assert.equal(state.tokens, 1);
  assert.equal(state.maintenance, 1);
  assert.equal(state.savedWrites || 0, 0);
});

test('concurrent getLoginInfo calls share a callback error and allow a later retry', async () => {
  const { auth } = setup();
  const failure = new Error('WeChat authorization incomplete');
  let calls = 0;
  auth.walletManager.getLoginInfo = async () => {
    if (++calls === 1) throw failure;
    return { nftAccount: 'cached', appAccount: new Uint8Array([1]) };
  };
  const results = await Promise.all([auth.getLoginInfo(), auth.getLoginInfo()]);
  assert.deepEqual(results, [[null, failure], [null, failure]]);
  assert.equal(auth.context.userInfo, undefined);
  assert.equal((await auth.getLoginInfo())[0].nftAccount, 'cached');
  assert.equal(calls, 2);
});

test('getLoginInfo never shares a remembered login with a concurrent opt-out', async () => {
  const { auth } = setup();
  const [restore, disabled] = await Promise.all([auth.getLoginInfo(), auth.getLoginInfo({ rememberLogin: false })]);
  assert.equal(restore[1], null);
  assert.equal(disabled[0], null);
  assert.ok(disabled[1]);
});

test('resumed OAuth policy also disables DApp-side account cache reads and writes', async () => {
  const state = setup();
  state.iframe = true;
  state.resumedOptions = { needQuickPassword: false, loginMethod: 'wechat' };
  let sent;
  state.auth.walletManager.openConnect = async (_account, options) => {
    sent = options;
    return { appAccount: new Uint8Array([1]), accountInfo: { nftAccount: 'fresh' } };
  };
  const [account, error] = await state.auth.accountLoginWithWallet();
  assert.equal(error, null);
  assert.ok(account);
  assert.equal(sent.needQuickPassword, false);
  assert.equal(state.savedReads || 0, 0);
  assert.equal(state.savedWrites || 0, 0);
});

test('public wallet login forwards per-call options and skips saved accounts when quick password is disabled', async () => {
  const state = setup();
  state.iframe = true;
  const calls = [];
  state.auth.walletManager.openConnect = async (accountInfo, options) => {
    calls.push({ accountInfo, options });
    return { appAccount: new Uint8Array([1]), nftAccount: 'new', ethAccount: '0x' + 'ab'.repeat(20),
      loginMethod: options.loginMethod || 'password', accountInfo: { nftAccount: 'new' } };
  };
  const options = { needQuickPassword: false, loginMethod: 'phone' };
  assert.equal((await state.auth.accountLoginWithWallet(options))[1], null);
  assert.deepEqual(calls[0].options, options);
  assert.equal(calls[0].accountInfo, null);
  assert.equal(state.savedReads || 0, 0);
  assert.equal(state.savedWrites || 0, 0);
  assert.equal((await state.auth.accountLoginWithWallet())[1], null);
  assert.deepEqual(calls[1].options, {});
  assert.equal(calls[1].accountInfo.nftAccount, 'saved');
  assert.equal(state.savedReads, 1);
  assert.equal(state.savedWrites, 1);
});

test('switching away from the password tab never caches an application key as a password profile', async () => {
  const state = setup();
  state.iframe = true;
  state.auth.walletManager.openConnect = async () => ({
    appAccount: appKey, nftAccount: 'current', loginMethod: 'wechat', ethAccount: '0x' + 'ab'.repeat(20),
    accountInfo: { nftAccount: 'current', account: appHex },
  });
  const [user, error] = await state.auth.accountLoginWithWallet({ loginMethod: 'password' });
  assert.ifError(error);
  assert.equal(user.accountInfo.account, appHex);
  assert.equal(state.savedReads, 1);
  assert.equal(state.savedWrites || 0, 0);
});

test('direct password authentication identifies the method even without an EVM address', async () => {
  const { auth } = setup();
  const [, error] = await auth.accountLogin('test-nft', 'password', '000000');
  assert.ifError(error);
  assert.equal(auth.context.userInfo.loginMethod, 'password');
  assert.equal(auth.context.userInfo.ethAccount, '');
});

function previousSession() {
  const ethAddress = '0x' + 'ab'.repeat(20);
  return {
    publicKey: { string: () => 'previous-key' }, privateKey: {}, parentPublicKey: {},
    userInfo: { nftAccount: 'previous', account: 'previous-key', ethAccount: ethAddress },
    accountInfo: { nftAccount: 'previous', account: ethAddress }, ethAddress,
    AccountBackupDc: { client: { token: 'previous' } }, dbThreadId: 'previous-database',
  };
}

for (const [name, login] of Object.entries(logins)) {
  test(name + ' never combines a new signer with the previous account or database', async () => {
    const { auth } = setup();
    const previous = previousSession();
    Object.assign(auth.context, previous);
    auth.getUserToken = async () => {
      assert.equal(auth.context.ethAddress, '');
      assert.equal(auth.context.userInfo, null);
      assert.notEqual(auth.context.accountInfo?.account, previous.ethAddress);
      assert.notEqual(auth.context.parentPublicKey, previous.parentPublicKey);
      assert.notEqual(auth.context.AccountBackupDc.client, previous.AccountBackupDc.client);
      assert.equal(auth.context.dbThreadId, '');
    };
    const [, error] = await login(auth);
    assert.ifError(error);
    assert.equal(auth.context.userInfo.nftAccount, 'test-nft');
    assert.equal(auth.context.ethAddress, '');
    assert.equal(auth.context.dbThreadId, '');
  });

  test(name + ' token failure restores the complete prior identity', async () => {
    const { auth, failureError } = setup('token');
    const previous = previousSession();
    Object.assign(auth.context, previous);
    const [, error] = await login(auth);
    assert.equal(error, failureError);
    for (const [key, value] of Object.entries(previous)) assert.equal(auth.context[key], value, key);
    assert.equal(auth.context.AccountBackupDc.client.token, 'previous');
  });
}

test('a repeated restore of the same account preserves its database', async () => {
  const { auth } = setup();
  assert.ifError((await auth.getLoginInfo())[1]);
  auth.context.dbThreadId = 'active-database';
  assert.ifError((await auth.getLoginInfo())[1]);
  assert.equal(auth.context.dbThreadId, 'active-database');
});

test('a delayed EVM lookup cannot replace the current login address', async () => {
  const { auth } = setup();
  const pending = Promise.withResolvers();
  auth.walletManager.getEvmAccount = () => pending.promise;
  const lookup = auth.getEvmAccountFromWallet();
  const current = previousSession();
  Object.assign(auth.context, current);
  pending.resolve('0x' + 'cc'.repeat(20));
  const [address, error] = await lookup;
  assert.equal(address, null);
  assert.ok(error);
  assert.equal(auth.context.ethAddress, current.ethAddress);
});

test('the selected password wallet cannot supply or replace an application login address', async () => {
  for (const loginMethod of ['wechat', 'phone']) {
    for (const ethAccount of ['', '0x' + '22'.repeat(20)]) {
      const { auth } = setup();
      auth.context.userInfo = { loginMethod, ethAccount };
      auth.context.ethAddress = ethAccount;
      auth.walletManager.getEvmAccount = async () => '0x' + '33'.repeat(20);
      const [address, error] = await auth.getEvmAccountFromWallet();
      assert.equal(address, null);
      assert.equal(error.code, 'INVALID_WALLET_ADDRESS');
      assert.equal(auth.context.ethAddress, ethAccount);
    }
  }
});

test('a backup token error invalidates the token issued for the failed replacement', async () => {
  const { auth } = setup();
  delete auth.getUserToken; // Run the actual SDK token and backup-node flow.
  const previous = previousSession();
  Object.assign(auth.context, previous);
  const client = auth.context.connectedDc.client;
  client.GetToken = async (_app, key, sign) => {
    await sign(Uint8Array.of(1));
    return client.token = key;
  };
  client.ClearToken = async () => { client.token = ''; };
  auth.newDcClient = async () => ({ GetToken: async () => { throw new Error('backup unavailable'); } });
  const [, error] = await logins.password(auth);
  assert.equal(error.message, 'backup unavailable');
  assert.equal(client.token, '');
  assert.equal(auth.context.AccountBackupDc, previous.AccountBackupDc);
  assert.equal(auth.context.userInfo, previous.userInfo);
});

test('a pending signature cannot complete under a different login', async () => {
  const { auth } = setup();
  delete auth.getUserToken;
  const signing = Promise.withResolvers(), signed = Promise.withResolvers();
  auth.walletManager.sign = async () => { signing.resolve(); return signed.promise; };
  auth.context.connectedDc.client.GetToken = async (_app, _key, sign) => {
    await sign(Uint8Array.of(1));
    return 'token';
  };
  const restore = auth.getLoginInfo();
  await signing.promise;
  auth.getUserToken = async () => {};
  assert.ifError((await logins.password(auth))[1]);
  signed.resolve(Uint8Array.of(2));
  const [expired, error] = await restore;
  assert.equal(expired, null);
  assert.match(error.message, /登录状态已变更/);
  assert.equal(auth.context.userInfo.loginMethod, 'password');
});

test('a delayed backup connection cannot replace the new user’s node', async () => {
  const { auth } = setup();
  delete auth.getUserToken;
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  auth.context.connectedDc.client.GetToken = async () => 'token';
  auth.newDcClient = async () => { reached.resolve(); return resume.promise; };
  const restore = auth.getLoginInfo();
  await reached.promise;
  auth.getUserToken = async () => {};
  assert.ifError((await logins.password(auth))[1]);
  const current = auth.context.AccountBackupDc.client;
  resume.resolve({ GetToken: async () => assert.fail('stale backup') });
  assert.match((await restore)[1].message, /登录状态已变更/);
  assert.equal(auth.context.AccountBackupDc.client, current);
});

test('logout while a direct password token is pending cannot restore the user', async () => {
  const { dc, auth } = setupInit(false);
  await dc.init();
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  auth.getUserToken = () => { reached.resolve(); return resume.promise; };
  const login = logins.password(auth);
  await reached.promise;
  await dc.exit();
  resume.resolve();
  const [result, error] = await login;
  assert.ok(!result);
  assert.match(error.message, /登录状态已变更/);
  assert.equal(dc.userInfo, null);
  assert.equal(dc.privateKey, undefined);
  assert.equal(dc.parentPublicKey, undefined);
  assert.equal(dc.ethAddress, '');
});

test('two callers sharing one wallet response obtain one session and one token', async () => {
  const state = setup();
  const { auth } = state;
  const response = { appAccount: appKey, nftAccount: 'same', loginMethod: 'wechat' };
  auth.walletManager.openConnect = async () => response;
  const results = await Promise.all([auth.accountLoginWithWallet(), auth.accountLoginWithWallet()]);
  for (const [account, error] of results) {
    assert.ifError(error);
    assert.equal(account, response);
  }
  assert.equal(state.tokens, 1);
  assert.equal(state.maintenance, 1);
});

test('a slow restore cannot overwrite a subsequent manual login during token retrieval', async () => {
  const { auth } = setup();
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  auth.walletManager.getLoginInfo = async () => ({
    appAccount: appKey, nftAccount: 'old', loginMethod: 'password', ethAccount: '0x' + '11'.repeat(20),
  });
  auth.walletManager.openConnect = async () => ({
    appAccount: new Uint8Array(32).fill(3), nftAccount: 'new', loginMethod: 'wechat', ethAccount: '0x' + '22'.repeat(20),
  });
  auth.getUserToken = () => { reached.resolve(); return resume.promise; };
  const oldLogin = auth.getLoginInfo();
  await reached.promise;
  auth.getUserToken = async () => {};
  const [current, error] = await auth.accountLoginWithWallet();
  assert.ifError(error);
  resume.resolve();
  const [old, expired] = await oldLogin;
  assert.equal(old, null);
  assert.match(expired.message, /登录状态已变更/);
  assert.equal(auth.context.userInfo, current);
  assert.equal(auth.context.accountInfo.nftAccount, 'new');
  assert.equal(auth.context.ethAddress, current.ethAccount);
});

test('failed replacement does not leave the temporary identity of a pending restore', async () => {
  const { auth } = setup();
  const guest = { privateKey: {}, publicKey: {}, ethAddress: '' };
  Object.assign(auth.context, guest);
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  auth.getUserToken = () => { reached.resolve(); return resume.promise; };
  const restore = auth.getLoginInfo();
  await reached.promise;
  auth.getUserToken = async () => { throw new Error('token failed'); };
  const [, error] = await auth.accountLoginWithWallet();
  assert.match(error.message, /token failed/);
  resume.resolve();
  assert.match((await restore)[1].message, /登录状态已变更/);
  for (const key of Object.keys(guest)) assert.equal(auth.context[key], guest[key]);
  assert.equal(auth.context.userInfo, undefined);
});

test('the low-level wallet call keeps accountInfo as the first argument', async () => {
  const state = setup();
  const accountInfo = { nftAccount: 'legacy-account' };
  const options = { needQuickPassword: false, loginMethod: 'password' };
  state.auth.walletManager.openConnect = async (...args) => {
    assert.deepEqual(args, [accountInfo, options]);
    return { appAccount: new Uint8Array([1]) };
  };
  await state.auth.accountLoginWithWalletCall(accountInfo, options);
});
for (const [name, login] of Object.entries(logins)) {
  for (const failure of [undefined, 'space', 'space-result', 'times', 'usage', 'lookup']) {
    test(`${name} login survives resource ${failure || 'success'} and completes the session`, async () => {
      const state = setup(failure);
      const [result, error] = await login(state.auth);
      assert.equal(error, null);
      assert.ok(result);
      assert.equal(state.auth.context.userInfo.nftAccount, 'test-nft');
      assert.equal(state.maintenance, 1);
      assert.equal(state.warnings.length, failure ? 1 : 0);
      if (failure) assert.equal(state.warnings[0][1], state.failureError);
      if (!failure) assert.deepEqual(state.resources, ['usage', 'space', 'times']);
      if (failure === 'space' || failure === 'space-result') assert.deepEqual(state.resources, ['usage', 'space']);
      if (failure === 'times') assert.deepEqual(state.resources, ['usage', 'space', 'times']);
    });
  }
  const failures = name === 'password' ? ['password', 'registration', 'token'] : ['wallet', 'token'];
  for (const failure of failures) {
    test(`${name} login still rejects ${failure} failures`, async () => {
      const state = setup(failure);
      const [result, error] = await login(state.auth);
      assert.ok(!result);
      assert.equal(error, state.failureError);
      assert.equal(state.auth.context.userInfo, undefined);
      assert.equal(state.maintenance, 0);
      assert.deepEqual(state.resources, []);
    });
  }
}

test('public account generation forwards cancellation options', async () => {
  const state = setup();
  const options = { signal: new AbortController().signal };
  assert.deepEqual(await state.auth.generateAppAccount('dclogin', 'test mnemonic', options), ['key', null]);
  assert.equal(state.registrationOptions, options);
});

test('public account generation requires no extra options', async () => {
  const state = setup();
  assert.deepEqual(await state.auth.generateAppAccount('dclogin', 'test mnemonic'), ['key', null]);
  assert.deepEqual(state.registrationOptions, {});
});

for (const [name, login] of Object.entries(logins)) {
  for (const blocksAfterExpiry of [0, 1, 432000, 432001]) {
    test(`${name} login enforces retention at expiry + ${blocksAfterExpiry} blocks`, async () => {
      const state = setup();
      state.blockHeight = state.expireNumber + blocksAfterExpiry;
      const [result, error] = await login(state.auth);
      if (blocksAfterExpiry > 432000) {
        assert.ok(!result);
        assert.equal(error.name, 'StorageRetentionExpired');
        assert.equal(state.tokens, 0);
        assert.equal(state.registrations, 0);
        assert.equal(state.auth.context.userInfo, undefined);
        assert.equal(state.maintenance, 0);
        assert.equal(state.renewals, 0);
      } else {
        assert.equal(error, null);
        assert.ok(result);
        assert.equal(state.maintenance, 1);
        assert.equal(state.renewals, blocksAfterExpiry > 0 && name !== 'password' ? 1 : 0);
        if (blocksAfterExpiry > 0) assert.equal(state.auth.context.dbThreadId, '');
      }
      if (blocksAfterExpiry > 0) assert.deepEqual(state.resources, []);
    });
  }
  for (const failure of ['subscription', 'height']) {
    test(`${name} login cannot bypass retention when ${failure} query fails`, async () => {
      const state = setup(failure);
      const [result, error] = await login(state.auth);
      assert.ok(!result);
      assert.equal(error, state.failureError);
      assert.equal(state.tokens, 0);
      assert.equal(state.maintenance, 0);
      assert.equal(state.auth.context.userInfo, undefined);
    });
  }
  test(`${name} login rejects an unavailable block height`, async () => {
    const state = setup();
    state.blockHeight = 0;
    const [result, error] = await login(state.auth);
    assert.ok(!result);
    assert.equal(error.name, 'StorageStatusUnavailable');
    assert.equal(state.tokens, 0);
  });
}

const dappLogins = {
  'DApp password': auth => auth.accountLogin('test-nft', 'password', '000000', { skipStorageCheck: true }),
};
for (const [name, login] of Object.entries(dappLogins)) {
  test(`${name} login completes without a storage subscription lookup`, async () => {
    const state = setup();
    state.auth.context.dcChain.getUserInfoWithAccount = async () => assert.fail('subscription lookup');
    state.auth.context.dcChain.getBlockHeight = async () => assert.fail('block height lookup');
    await assert.doesNotReject(async () => {
      const [result, error] = await login(state.auth);
      assert.equal(error, null);
      assert.ok(result);
    });
    assert.equal(state.tokens, 1);
    assert.equal(state.renewals, 0);
    assert.equal(state.auth.context.dbThreadId, '');
  });
}

for (const name of ['wallet', 'restore']) {
  test(name + ' only confirms storage after the DC token is issued', async () => {
    const state = setup();
    await logins[name](state.auth);
    assert.equal(state.confirmedAfterTokens, 1);
    const failed = setup('token');
    await logins[name](failed.auth);
    assert.equal(failed.confirmedAfterTokens, undefined);
  });
}

test('explicit opt-out skips DApp account cache even with password login', async () => {
  const state = setup();
  state.iframe = true;
  state.auth.walletManager.openConnect = async info => {
    assert.equal(info, null);
    return { appAccount: new Uint8Array([1]), accountInfo: { nftAccount: 'new' } };
  };
  const [, error] = await state.auth.accountLoginWithWallet({
    needQuickPassword: true, loginMethod: 'password', rememberLogin: false,
  });
  assert.equal(error, null);
  assert.equal(state.savedReads || 0, 0);
  assert.equal(state.savedWrites || 0, 0);
});

for (const method of ['getLoginInfo', 'accountLoginWithWallet']) {
  const address = '0x' + 'aB'.repeat(20);
  const testLogin = async (data) => {
    const state = setup();
    const { auth } = state;
    auth.context.ethAddress = '0x' + 'ff'.repeat(20);
    auth.context.accountInfo = { nftAccount: 'other', account: auth.context.ethAddress };
    auth.walletManager.openConnect = auth.walletManager.getLoginInfo = async () => ({
      appAccount: new Uint8Array([1]), nftAccount: 'current', ...data,
    });
    const [user, error] = await auth[method]({ requireEvmAddress: true });
    return { state, user, error };
  };
  test(method + ' repairs the address only from this login', async () => {
    for (const data of [
      { ethAccount: ' ' + address.slice(2) + ' ' },
      { ethAccount: address },
      { accountInfo: { nftAccount: 'current', account: address } },
    ]) {
      const { state, user, error } = await testLogin(data);
      assert.ifError(error);
      assert.equal(user.ethAccount, address);
      assert.equal(state.auth.context.ethAddress, address);
      assert.equal(state.tokens, 1);
    }
  });
  test(method + ' rejects incomplete or conflicting wallet sessions before issuing tokens', async () => {
    for (const data of [
      {}, { ethAccount: '0x12' }, { ethAccount: '0x' + '0'.repeat(40) },
      { accountInfo: { nftAccount: 'other', account: address } },
      { ethAccount: address, accountInfo: { nftAccount: 'current', account: '0x' + '22'.repeat(20) } },
    ]) {
      const { state, user, error } = await testLogin(data);
      assert.equal(user, null);
      assert.equal(error.code, 'INVALID_WALLET_ADDRESS');
      assert.equal(state.tokens, 0);
      assert.equal(state.auth.context.publicKey, undefined);
    }
  });
}
test('wallet password preference cannot turn the DApp account cache back on', async () => {
  const state = setup();
  state.iframe = true;
  state.auth.walletManager.resolveLoginOptions = () => ({ loginMethod: 'password', needQuickPassword: true, rememberLogin: true });
  state.auth.walletManager.openConnect = async (accountInfo, options) => {
    assert.equal(accountInfo, null);
    assert.equal(options.loginMethod, 'password');
    return { appAccount: Uint8Array.of(1), accountInfo: { nftAccount: 'verified' } };
  };
  const [, error] = await state.auth.accountLoginWithWallet({ needQuickPassword: false, rememberLogin: true });
  assert.equal(error, null);
  assert.equal(state.savedReads || 0, 0);
  assert.equal(state.savedWrites || 0, 0);
});

// Run DC.init with the real AuthModule and stub only the network and wallet boundary.
const dcFile = new URL('../../lib/dc.ts', import.meta.url);
const dcSource = ts.createSourceFile(dcFile.pathname, readFileSync(dcFile, 'utf8'), ts.ScriptTarget.Latest, true);
const dcClass = dcSource.statements.find(s => ts.isClassDeclaration(s) && s.name?.text === 'DC');
const initMethods = dcClass.members.filter(member =>
  ['init', 'initializeDC', 'setAccountInfo', 'exit'].includes(member.name?.getText(dcSource))
).map(member => member.getText(dcSource));
const initCode = ts.transpileModule('class DC {' + initMethods.join('\n') + '}', {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;

function setupInit(callback = true, failure) {
  const state = setup(failure);
  const { auth } = state;
  const DC = new Function('logger', 'DCGrpcServer', 'dc_protocol', 'Ed25519PrivKey', 'isIframeOpen',
    initCode + '; return DC;')(
    { info() {}, warn() {}, error() {} }, class { start() {} }, 'test',
    { fromSeed: () => ({ publicKey: 'guest' }) }, () => false,
  );
  const dc = Object.assign(new DC(), auth.context, {
    auth,
    moduleSystem: { initializeAll: async () => true },
    newDcClient: async () => ({}),
  });
  auth.context = dc;
  dc.dcChain.create = async () => true;
  dc.dcutil._createHeliaNode = async () => ({ libp2p: { dial: async () => {} } });
  dc.dcutil.getDefaultDcNodeAddr = async () => 'peer';
  let pending = callback;
  const restore = auth.walletManager.getLoginInfo;
  state.lookups = 0;
  auth.walletManager.hasWechatCallback = () => pending;
  auth.walletManager.exitLogin = async () => {
    // WalletManager clears both keys synchronously before waiting for the bridge.
    dc.privateKey = undefined;
    dc.publicKey = undefined;
  };
  auth.walletManager.getLoginInfo = async options => {
    state.lookups++;
    pending = false;
    return restore(options);
  };
  return { dc, auth, state };
}

for (const method of ['getLoginInfo', 'accountLoginWithWallet']) {
  test('DC.init completes WeChat once before returning and shares the result with ' + method, async () => {
    const { dc, auth, state } = setupInit();
    const steps = [];
    assert.deepEqual(await Promise.all([dc.init(async step => steps.push(step)), dc.init()]), [true, true]);
    assert.deepEqual(steps, [0, 1, 2, 3, 4]);
    assert.equal(dc.userInfo.nftAccount, 'test-nft');
    assert.equal(dc.publicKey.string(), 'app-public');
    assert.equal(dc.privateKey, null);
    assert.equal(await dc.init(), true);
    const [account, error] = await auth[method]({ rememberLogin: false });
    assert.equal(error, null);
    assert.equal(account, dc.userInfo);
    assert.equal(state.tokens, 1);
    assert.equal(state.lookups, 1);
    assert.equal(state.maintenance, 1);
  });

  test('DC.init keeps DC usable and forwards a rejected callback to ' + method, async () => {
    const { dc, auth, state } = setupInit(true, 'wallet');
    assert.equal(await dc.init(), true);
    assert.equal(dc.publicKey, 'guest');
    assert.deepEqual(await auth[method](), [null, state.failureError]);
    assert.equal(state.lookups, 1);
    assert.equal(state.tokens, 0);
  });
}

test('first WeChat return lets legacy DApps restore the account immediately after init', async () => {
  for (const appId of ['sample-one', 'sample-two']) {
    const { dc, auth, state } = setupInit();
    dc.appInfo.appId = appId;
    const key = 'dc_auto_login_session_' + appId;
    state.storage.set('dc_auto_login_session_other', '1');
    assert.equal(await dc.init(), true);
    assert.equal(state.storage.get(key), '1');
    const [account, error] = await auth.getLoginInfo();
    assert.ifError(error);
    assert.equal(account.nftAccount, 'test-nft');
    assert.equal(state.lookups, 1);
    await dc.exit();
    assert.deepEqual([...state.storage], [['dc_auto_login_session_other', '1']]);
  }
});

for (const method of ['accountLoginWithWallet', 'getLoginInfo']) {
  test(method + ' cannot re-create a session after logout or a change of app', async () => {
    for (const change of ['exit', 'switch']) {
      const { dc, auth, state } = setupInit(false);
      await dc.init();
      const reached = Promise.withResolvers();
      const resume = Promise.withResolvers();
      auth.getUserToken = () => { reached.resolve(); return resume.promise; };
      const login = auth[method]();
      await reached.promise;
      if (change === 'exit') await dc.exit();
      else dc.appInfo = { appId: 'next-app' };
      resume.resolve();
      const [account, error] = await login;
      assert.equal(account, null);
      assert.match(error.message, /登录状态已变更/);
      assert.ok(!dc.userInfo);
      assert.equal(dc.publicKey, change === 'exit' ? undefined : 'guest');
      assert.equal(state.storage.size, 0);
      assert.equal(state.maintenance, 0);
    }
  });
}

test('legacy auto-login opt-out reaches the wallet on login and WeChat return', async () => {
  for (const callback of [true, false]) {
    const { dc, auth, state } = setupInit(callback);
    state.storage.set('dc_auto_login_pref_dclogin', '0');
    const method = callback ? 'getLoginInfo' : 'openConnect';
    const original = auth.walletManager[method];
    let requested;
    auth.walletManager[method] = async (...args) => {
      requested = args.at(-1).rememberLogin;
      return original(...args);
    };
    await dc.init();
    assert.ifError((await auth.accountLoginWithWallet())[1]);
    assert.equal(requested, false);
    assert.deepEqual([...state.storage], [['dc_auto_login_pref_dclogin', '0']]);
  }
});

test('explicit rememberLogin overrides a legacy preference without changing it', async () => {
  const { auth, storage } = setup();
  storage.set('dc_auto_login_pref_dclogin', '0');
  const connect = auth.walletManager.openConnect;
  auth.walletManager.openConnect = async (info, options) => {
    assert.equal(options.rememberLogin, true);
    return connect(info, options);
  };
  assert.ifError((await auth.accountLoginWithWallet({ rememberLogin: true }))[1]);
  assert.equal(storage.get('dc_auto_login_pref_dclogin'), '0');
  assert.equal(storage.get('dc_auto_login_session_dclogin'), '1');
});

test('a late remember setting cannot put the session marker back after exit', async () => {
  const { dc, auth, state } = setupInit();
  await dc.init();
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  auth.walletManager.setRememberLogin = () => { reached.resolve(); return resume.promise; };
  const setting = auth.setRememberLogin(true);
  await reached.promise;
  await dc.exit();
  resume.resolve();
  await assert.rejects(setting, /登录状态已变更/);
  assert.equal(state.storage.size, 0);
});

test('failed token requests keep the previous identity on a manual login', async () => {
  const { auth, storage } = setup('token');
  const guest = { privateKey: {}, publicKey: {}, ethAddress: '' };
  Object.assign(auth.context, guest);
  const [, error] = await auth.accountLoginWithWallet();
  assert.ok(error);
  for (const key of Object.keys(guest)) assert.equal(auth.context[key], guest[key]);
  assert.equal(storage.size, 0);
});

test('wallet login and remember settings sync only the session marker', async () => {
  const { auth, storage } = setup();
  const key = 'dc_auto_login_session_dclogin';
  storage.set('dc_auto_login_pref_other', '0');
  auth.walletManager.setRememberLogin = async () => {};
  assert.ifError((await auth.accountLoginWithWallet())[1]);
  assert.equal(storage.get(key), '1');
  await auth.setRememberLogin(false);
  assert.equal(storage.has(key), false);
  await auth.setRememberLogin(true);
  assert.equal(storage.get(key), '1');
  assert.ifError((await auth.accountLoginWithWallet({ rememberLogin: false }))[1]);
  assert.deepEqual([...storage], [['dc_auto_login_pref_other', '0']]);
});

test('a WeChat opt-out survives navigation even with an older wallet bridge', async () => {
  const { dc, state } = setupInit();
  state.resumedOptions = { rememberLogin: false };
  assert.equal(await dc.init(), true);
  assert.equal(dc.userInfo.nftAccount, 'test-nft');
  assert.equal(state.storage.size, 0);
});

test('a failed wallet save does not advertise a restorable session', async () => {
  const { auth, storage } = setup();
  const connect = auth.walletManager.openConnect;
  auth.walletManager.openConnect = async () => ({ ...await connect(), loginRemembered: false });
  assert.ifError((await auth.accountLoginWithWallet())[1]);
  assert.equal(storage.size, 0);
});

test('blocked storage does not break WeChat login or logout', async () => {
  const { dc, state } = setupInit();
  state.storage.get = state.storage.set = state.storage.delete = () => { throw new Error('blocked'); };
  assert.equal(await dc.init(), true);
  assert.equal(dc.userInfo.nftAccount, 'test-nft');
  await dc.exit();
});

test('DC.init does not look up a saved account on an ordinary visit', async () => {
  const { dc, state } = setupInit(false);
  assert.equal(await dc.init(), true);
  assert.equal(state.storage.size, 0);
  assert.equal(state.lookups, 0);
  assert.equal(dc.publicKey, 'guest');
});

test('logout discards an unread startup login', async () => {
  const { dc, auth } = setupInit();
  await dc.init();
  await dc.exit();
  auth.walletManager.getLoginInfo = async () => { throw new Error('not logined'); };
  assert.equal((await auth.getLoginInfo())[1].message, 'not logined');
  assert.equal(dc.userInfo, null);
});

test('a failed WeChat token request restores the temporary identity and preserves the error', async () => {
  const { dc, auth, state } = setupInit(true, 'token');
  assert.equal(await dc.init(), true);
  assert.equal(state.storage.size, 0);
  assert.equal(dc.publicKey, 'guest');
  assert.equal(dc.privateKey.publicKey, 'guest');
  assert.deepEqual(await auth.getLoginInfo(), [null, state.failureError]);
});

test('an opt-out after initialization removes the remembered login without another authorization', async () => {
  const { dc, auth, state } = setupInit();
  const toggles = [];
  auth.walletManager.setRememberLogin = async enabled => { toggles.push(enabled); };
  await dc.init();
  dc.userInfo.loginRemembered = true;
  const [account, error] = await auth.getLoginInfo({ rememberLogin: false });
  assert.equal(error, null);
  assert.deepEqual(toggles, [false]);
  assert.equal(account.loginRemembered, false);
  assert.equal(state.storage.size, 0);
  assert.equal(state.lookups, 1);
});

test('strict address checks cannot reuse a concurrent unrestricted restore', async () => {
  const { auth } = setup();
  const [normal, strict] = await Promise.all([
    auth.getLoginInfo(), auth.getLoginInfo({ requireEvmAddress: true }),
  ]);
  assert.ifError(normal[1]);
  assert.equal(strict[0], null);
  assert.ok(strict[1]);
});

const appKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const appHex = '0x' + Buffer.from(appKey).toString('hex');

for (const mode of ['phone', 'wechat', 'refresh']) {
  test(mode + ' keeps the NFT account in both the login result and the DApp profile', async () => {
    const { dc, auth, state } = setupInit(mode === 'wechat');
    const profile = { nftAccount: 'current', name: 'display name', account: appHex, type: 'DCT' };
    auth.walletManager.getLoginInfo = auth.walletManager.openConnect = async () => ({
      appAccount: appKey, nftAccount: 'current', ethAccount: '',
      ...(mode === 'refresh' ? {} : { accountInfo: profile }),
    });
    await dc.init();
    const [user, error] = mode === 'phone'
      ? await auth.accountLoginWithWallet({ loginMethod: 'phone' })
      : await auth.getLoginInfo();
    assert.ifError(error);
    assert.equal(user.nftAccount, 'current');
    assert.equal(user.accountInfo, dc.accountInfo);
    dc.setAccountInfo(user);
    assert.equal(dc.accountInfo, user.accountInfo);
    assert.equal(dc.accountInfo.nftAccount, 'current');
    assert.equal(dc.accountInfo.account, appHex);
    assert.equal(dc.accountInfo.name, mode === 'refresh' ? 'current' : 'display name');
    assert.equal(user.account, 'app-public');
    assert.equal(dc.ethAddress, '');
    assert.equal(state.storage.get('dc_auto_login_session_dclogin'), '1');
    assert.equal(state.tokens, 1);
    const explicit = { ...dc.accountInfo, name: 'updated' };
    dc.setAccountInfo(explicit);
    assert.equal(dc.accountInfo, explicit);
  });
}

test('phone and WeChat sign-in and refresh retain the actual method, application key and EVM address', async () => {
  const ethAccount = '0x' + 'ab'.repeat(20);
  for (const loginMethod of ['phone', 'wechat']) {
    for (const method of ['accountLoginWithWallet', 'getLoginInfo']) {
      const { auth } = setup();
      auth.walletManager.openConnect = auth.walletManager.getLoginInfo = async () => ({
        appAccount: appKey, nftAccount: 'current', ethAccount, loginMethod,
        ...(method === 'getLoginInfo' ? {} : { accountInfo: { nftAccount: 'current', account: appHex } }),
      });
      const [user, error] = await auth[method]({ requireEvmAddress: true });
      assert.ifError(error);
      assert.equal(user.accountInfo.account, appHex);
      assert.equal(user.loginMethod, loginMethod);
      assert.equal(user.ethAccount, ethAccount);
      assert.equal(auth.context.ethAddress, ethAccount);
    }
  }
});

test('a legacy bridge can supply a matching application profile and ethAccount without identifying the login method', async () => {
  const ethAccount = '0x' + 'ab'.repeat(20);
  for (const method of ['getLoginInfo', 'accountLoginWithWallet']) {
    const { auth } = setup();
    const profile = { nftAccount: 'current', name: 'display name', type: 'DCT', account: appHex };
    auth.walletManager.getLoginInfo = auth.walletManager.openConnect = async () => ({
      appAccount: appKey, nftAccount: 'current', ethAccount, accountInfo: profile, signatureType: 'ed25519',
    });
    const [user, error] = await auth[method]({ loginMethod: 'password', requireEvmAddress: true });
    assert.ifError(error);
    assert.equal(user.loginMethod, undefined);
    assert.equal(user.ethAccount, ethAccount);
    assert.deepEqual(user.accountInfo, profile);
    assert.deepEqual(auth.context.accountInfo, profile);
  }
});

test('a legacy EVM login rejects an application profile from another NFT or key', async () => {
  const ethAccount = '0x' + 'ab'.repeat(20);
  for (const info of [
    { nftAccount: 'other', account: appHex },
    { nftAccount: 'current', account: '0x' + 'ff'.repeat(32) },
  ]) {
    const { auth } = setup();
    auth.walletManager.getLoginInfo = async () => ({
      appAccount: appKey, nftAccount: 'current', ethAccount, accountInfo: { ...info, name: 'wrong' },
    });
    const [user, error] = await auth.getLoginInfo({ requireEvmAddress: true });
    assert.ifError(error);
    assert.equal(user.accountInfo.account, ethAccount);
    assert.equal(user.accountInfo.name, 'current');
  }
});

test('restored EVM profiles keep their wallet address separate from the application key', async () => {
  const { auth } = setup();
  const ethAccount = '0x' + 'ab'.repeat(20);
  auth.walletManager.getLoginInfo = async () => ({
    appAccount: appKey, nftAccount: 'current', ethAccount,
  });
  const [user, error] = await auth.getLoginInfo({ requireEvmAddress: true });
  assert.ifError(error);
  assert.equal(user.accountInfo.account, ethAccount);
  assert.equal(user.accountInfo.nftAccount, 'current');
  assert.equal(auth.context.ethAddress, ethAccount);
  assert.equal(user.account, 'app-public');
});

test('mismatched metadata cannot supply a profile for another account', async () => {
  for (const info of [
    { nftAccount: 'other', account: appHex },
    { nftAccount: 'current', account: '0x' + '33'.repeat(32) },
    { nftAccount: 'current', account: '0x1234' },
  ]) {
    const { auth } = setup();
    auth.walletManager.openConnect = async () => ({
      appAccount: appKey, nftAccount: 'current', ethAccount: '', accountInfo: { ...info, name: 'wrong' },
    });
    const [user, error] = await auth.accountLoginWithWallet();
    assert.ifError(error);
    assert.equal(user.accountInfo.nftAccount, 'current');
    assert.equal(user.accountInfo.account, appHex);
    assert.notEqual(user.accountInfo.name, 'wrong');
    assert.equal(user.ethAccount, '');
  }
});

test('the application key never satisfies a required EVM address', async () => {
  const { auth, storage } = setup();
  auth.walletManager.getLoginInfo = async () => ({
    appAccount: appKey, nftAccount: 'current', ethAccount: '',
    accountInfo: { nftAccount: 'current', account: appHex },
  });
  const [, error] = await auth.getLoginInfo({ requireEvmAddress: true });
  assert.equal(error.code, 'INVALID_WALLET_ADDRESS');
  assert.equal(storage.size, 0);
});

test('a phone login cannot substitute an EVM profile for a missing ethAccount', async () => {
  const { auth } = setup();
  auth.walletManager.getLoginInfo = async () => ({
    appAccount: appKey, loginMethod: 'phone', nftAccount: 'current', ethAccount: '',
    accountInfo: { nftAccount: 'current', account: '0x' + '11'.repeat(20) },
  });
  const [, error] = await auth.getLoginInfo({ requireEvmAddress: true });
  assert.equal(error.code, 'INVALID_WALLET_ADDRESS');
});

test('an old bridge omitting ethAccount clears stale addresses without changing login preference', async () => {
  const { auth } = setup();
  auth.context.ethAddress = '0x' + 'ab'.repeat(20);
  auth.context.accountInfo = { nftAccount: 'previous', account: auth.context.ethAddress };
  auth.walletManager.confirmWalletLogin = async account => {
    assert.equal(account.ethAccount, undefined);
  };
  const [, error] = await auth.getLoginInfo();
  assert.ifError(error);
  assert.equal(auth.context.ethAddress, '');
  assert.equal(auth.context.accountInfo.nftAccount, 'test-nft');
  assert.ok(!auth.context.accountInfo.account);
});

for (const method of ['getLoginInfo', 'accountLoginWithWallet']) {
  test(method + ' checks the address when consuming a startup WeChat login', async () => {
    const { dc, auth, state } = setupInit();
    await dc.init();
    const [account, error] = await auth[method]({ requireEvmAddress: true });
    assert.equal(account, null);
    assert.equal(error.code, 'INVALID_WALLET_ADDRESS');
    assert.equal(state.lookups, 1);
  });
}
