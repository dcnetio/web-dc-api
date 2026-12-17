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
  const dependencies = {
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
    return { appAccount: new Uint8Array([1]), accountInfo: { nftAccount: 'new' } };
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
