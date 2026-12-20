import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { hexToBytes } from '@noble/curves/abstract/utils';

// Keep the SDK's lookup, signing preimage and write decisions. Stub only
// external chain and wallet I/O, key decoding and the outgoing RPC.
const deps = {
  'module-system': { CoreModuleName: { UTIL: 'util' } },
  logger: { createLogger: () => ({}) },
  utils: {
    getPeerIdString: () => 'peer',
    uint32ToLittleEndianBytes: () => new Uint8Array(4),
    uint8ArrayToHex: bytes => Buffer.from(bytes).toString('hex'),
    hexToBytes,
  },
  ed25519: { Ed25519PubKey: { unmarshalString: () => ({ bytes: () => new Uint8Array(32) }) } },
  client: { UtilClient: class {
    constructor(client) { this.client = client; }
    async setAppInfo(...args) { this.client.requests.push(args); }
  } },
};
function load(path, bindings = deps) {
  const source = readFileSync(new URL('../../lib/' + path + '.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const result = {};
  new Function('exports', 'require', compiled)(result, id => bindings[id.split('/').pop()] || {});
  return result;
}
deps.error = load('common/error');
deps['wallet-address'] = load('common/wallet-address');
deps.manager = load('implements/util/manager');
const { UtilModule } = load('modules/util-module');
const { ChainUtil } = load('common/chain');

const address = '0x' + '88'.repeat(20);
async function setup() {
  const calls = { requests: [], signs: 0, lookups: 0 };
  const chain = new ChainUtil();
  chain.dcchainapi = { isReady: true, query: { dcNode: {
    appsInfo: async () => { calls.lookups++; return { isEmpty: true }; },
  } } };
  chain.getBlockHeight = async () => 22;
  const dc = {
    dcChain: chain,
    ethAddress: address,
    publicKey: { string: () => 'owner-public', bytes: () => new Uint8Array(32) },
    connectedDc: { nodeAddr: 'peer', client: { token: 'test', requests: calls.requests } },
    sign: async () => { calls.signs++; return new Uint8Array(64); },
  };
  const util = new UtilModule();
  await util.initialize(dc);
  return { dc, calls, util };
}

test('one explicit empty record produces one signed registration with a 20-byte recipient', async () => {
  const { dc, calls, util } = await setup();
  dc.ethAddress = address.slice(2);
  assert.deepEqual(await util.registerAppId('yiwuyiwu'), [true, null]);
  assert.equal(calls.lookups, 1);
  assert.equal(calls.signs, 1);
  assert.equal(calls.requests.length, 1);
  assert.deepEqual(calls.requests[0][2], hexToBytes(address.slice(2)));
});

test('all login methods default to ethAccount and accept a custom rewarder', async () => {
  for (const loginMethod of [undefined, 'password', 'phone', 'wechat']) {
    const { dc, calls, util } = await setup();
    dc.userInfo = { nftAccount: 'current', ethAccount: address, loginMethod };
    dc.ethAddress = deps['wallet-address'].loginWalletAddress(dc.userInfo);
    assert.deepEqual(await util.registerAppId('app'), [true, null]);
    dc.dcChain.getAPPInfo = async () => ({ owner: 'owner-public', rewarder: address, domain: '', fid: '' });
    const other = '0x' + '11'.repeat(20);
    assert.deepEqual(await util.setAppInfo('app', '', '', undefined, other), [true, null]);
    assert.deepEqual(calls.requests.map(request => request[2]), [address, other].map(a => hexToBytes(a.slice(2))));
    assert.equal(dc.ethAddress, address);
    assert.equal(dc.userInfo.ethAccount, address);
  }
});

test('creation cannot erase an existing app, publishing can update it', async () => {
  const { dc, calls, util } = await setup();
  dc.dcChain.getAPPInfo = async () => ({ owner: 'owner-public', rewarder: address, domain: '', fid: 'previous' });
  assert.equal((await util.registerAppId('app'))[1].code, 'APP_ID_EXISTS');
  assert.deepEqual(await util.setAppInfo('app', 'previous', ''), [true, null]);
  assert.equal(calls.signs, 0);
  assert.deepEqual(await util.setAppInfo('app', 'next', ''), [true, null]);
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.requests[0][6], 'next');
});

test('network failure, invalid chain data and empty responses never lead to a write', async () => {
  for (const lookup of [async () => null, async () => ({}), async () => { throw new Error('timeout'); }]) {
    const { dc, calls, util } = await setup();
    dc.dcChain.dcchainapi.query.dcNode.appsInfo = lookup;
    assert.equal((await util.registerAppId('app'))[1].code, 'APP_LOOKUP_FAILED');
    assert.ok((await util.setAppInfo('app', '', ''))[1]);
    assert.equal(calls.signs, 0);
    assert.equal(calls.requests.length, 0);
  }
});

test('a missing or invalid wallet never reaches the chain', async () => {
  for (const value of ['', undefined, '0x123', '0x' + '0'.repeat(40), '0x' + '11'.repeat(32)]) {
    const { dc, calls, util } = await setup();
    dc.ethAddress = value;
    assert.equal((await util.registerAppId('app'))[1].code, 'INVALID_WALLET_ADDRESS');
    assert.equal(calls.lookups, 0);
    assert.equal(calls.signs, 0);
  }
});

test('session changes during lookup or signing stop the RPC', async () => {
  for (const stage of ['lookup', 'sign']) {
    const { dc, calls, util } = await setup();
    if (stage === 'lookup') {
      const original = dc.dcChain.getAPPInfo;
      dc.dcChain.getAPPInfo = async id => {
        dc.publicKey = undefined;
        return original(id);
      };
    } else {
      dc.sign = async () => { dc.ethAddress = undefined; return new Uint8Array(64); };
    }
    assert.equal((await util.registerAppId('app'))[1].code, 'NO_USER_INFO');
    assert.equal(calls.requests.length, 0);
  }
});

// Exercise the actual per-client and shared token caches with no network I/O.
async function setupRpc() {
  const state = { tokens: [], payloads: [], issued: 0 };
  const { Client } = load('common/dcapi', {
    abort: { createAbortController: () => new AbortController() },
    'grpc-dc': { DCGrpcClient: class {
      async GetToken(_app, _key, sign) {
        await sign(new Uint8Array([1]));
        return 'token-' + ++state.issued;
      }
    } },
  });
  const { UtilClient } = load('implements/util/client', {
    error: deps.error,
    dcnet_proto: { dcnet: { pb: { SetAppInfoRequest: class {
      static encode(message) { return { finish: () => message }; }
    } } } },
    'grpc-libp2p-client': { Libp2pGrpcClient: class {
      constructor(_node, _peer, token) { this.token = token; }
      async unaryCall(method, bytes) {
        assert.equal(method, '/dcnet.pb.Service/SetAppInfo');
        state.tokens.push(this.token);
        state.payloads.push(bytes);
        if (state.reject) return state.reject();
        if (this.token === 'token-1') throw new Error('invalid token');
      }
    } },
  });
  const client = new Client({}, {}, 'peer', 'protocol');
  const dc = {
    appInfo: { appId: 'host' }, publicKey: { string: () => 'owner' },
    connectedDc: { client }, ethAddress: address,
    sign: async () => new Uint8Array(64),
  };
  await client.GetToken('host', 'owner', dc.sign);
  const rpc = new UtilClient(client, dc);
  const write = () => rpc.setAppInfo(new TextEncoder().encode('yiwuyiwu'),
    new Uint8Array(32), hexToBytes(address.slice(2)), new Uint8Array(), 22, 'peer', '', new Uint8Array(64));
  return { state, dc, write };
}

test('a rejected cached token is replaced before retrying the same signed request once', async () => {
  const { state, write } = await setupRpc();
  await write();
  assert.deepEqual(state.tokens, ['token-1', 'token-2']);
  assert.equal(state.payloads[0], state.payloads[1]);
});

test('a timeout or repeated rejection never loops or blindly replays a write', async () => {
  for (const message of ['deadline exceeded', 'invalid token']) {
    const { state, write } = await setupRpc();
    state.reject = () => { throw new Error(message); };
    await assert.rejects(write, { message });
    assert.deepEqual(state.tokens, message === 'invalid token' ? ['token-1', 'token-2'] : ['token-1']);
  }
});

test('an account switch during token refresh cancels the retry', async () => {
  const { dc, state, write } = await setupRpc();
  dc.sign = async () => { dc.publicKey = undefined; return new Uint8Array(64); };
  await assert.rejects(write, { code: 'NO_USER_INFO' });
  assert.deepEqual(state.tokens, ['token-1']);
});

test('concurrent rejections share one refresh without clearing the replacement token', async () => {
  const { state, write } = await setupRpc();
  await Promise.all([write(), write()]);
  assert.equal(state.issued, 2);
  assert.deepEqual(state.tokens, ['token-1', 'token-1', 'token-2', 'token-2']);
});

test('a late rejection cannot clear a new session or trigger its wallet', async () => {
  const { dc, state, write } = await setupRpc();
  state.reject = () => {
    dc.publicKey = { string: () => 'new-user' };
    dc.connectedDc.client.setToken('new-session', 'host', 'new-user');
    throw new Error('invalid token');
  };
  await assert.rejects(write, { code: 'NO_USER_INFO' });
  assert.equal(dc.connectedDc.client.token, 'new-session');
  assert.equal(state.issued, 1);
  assert.deepEqual(state.tokens, ['token-1']);
});
