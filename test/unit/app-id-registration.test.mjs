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
function load(path) {
  const source = readFileSync(new URL('../../lib/' + path + '.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const result = {};
  new Function('exports', 'require', compiled)(result, id => deps[id.split('/').pop()] || {});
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
