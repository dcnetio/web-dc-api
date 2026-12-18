import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as builderBlock from '../../lib/implements/file/builder-block.ts';
import * as helia from '@helia/unixfs';
import * as chunker from 'ipfs-unixfs-importer/chunker';
import * as layout from 'ipfs-unixfs-importer/layout';
import * as dagPb from '@ipld/dag-pb';
import { CID } from 'multiformats/cid';
import { Uint8ArrayList } from 'uint8arraylist';

// Run the real file manager without initializing browser transports.
function load(file, imports = {}) {
  const source = readFileSync(new URL('../../lib/' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(id => imports[id] ?? {}, exports);
  return exports;
}

const { FileManager } = load('implements/file/manager.ts', {
  './builder-block': builderBlock,
  '@helia/unixfs': helia,
  'ipfs-unixfs-importer/chunker': chunker,
  'ipfs-unixfs-importer/layout': layout,
  '@ipld/dag-pb': dagPb,
  'multiformats/cid': { CID },
  '../../common/abort': load('common/abort.ts'),
  '../../util/utils': load('util/utils.ts', { uint8arraylist: { Uint8ArrayList } }),
});

function setup() {
  const blocks = new Map();
  const blockstore = {
    async put(cid, bytes) { blocks.set(String(cid), bytes); return cid; },
    async has(cid) { return blocks.has(String(cid)); },
    async *get(cid) { yield blocks.get(String(cid)); },
  };
  return new FileManager({}, {}, {}, { blockstore }, { getPubkeyRaw: () => new Uint8Array(32) });
}

// dcnode/core/filedag.Import over the 32-byte DC header
// (zero pubkey, big-endian payload length) followed by zero-filled data.
for (const [storedSize, expected] of [
  [32, 'bafybeihxvwxzteeaqandsdiihmkdzqfmsx7s2mdv7oy6zg3owclsjpnpoy'],
  [262144, 'bafybeibjsq2fo3evpvwchfpetk5nnrheg2bbhjgkay5zbbkmuzfyfkw5gq'],
  [262145, 'bafybeieuco5sogmvlxp53xwmvizvh3joysch4f6r6yfik4kaw4vlovzx5q'],
  [786464, 'bafybeifoe7hbh7kzfqdzahejqblx5eylarvmhd4ijd6ngs4fwcgykjgq6m'],
  [1048576, 'bafybeigd5azhzq4rfcbgcwbavj23f6q2jf2nr5jskhflhgpxysibbwonsi'],
  [1048577, 'bafybeih5dggal22mzmr6aq6bdcrsdessfbtk7rciamq6jahdjlha6lafnq'],
  [3145747, 'bafybeic6lw5eawsdcxif3ei4ysrgbgmansa6jd5324gckjzzwqgolvq5qe'],
  [174 * 262144 + 1, 'bafybeidgxbtaks4utaqsfsakwlwo45uro7cs4w7iajx2h2yx6e6l6yaqua'],
]) {
  test(`single-file CID matches dcnode and dcsdk at ${storedSize} stored bytes`, async () => {
    const manager = setup();
    const file = new File([new Uint8Array(storedSize - 32)], 'test.bin');
    const [cid, error] = await manager.addFileInLocal(file, '');
    assert.ifError(error);
    assert.equal(cid, expected);
  });
}

test('the first 175 chunks still share a single root', async () => {
  const manager = setup();
  const file = {
    size: 174 * (1 << 20) + 1 - 32,
    slice(start, end) { return new Blob([new Uint8Array(Math.min(end, this.size) - start)]); },
  };
  const root = await manager._uploadLargeFileAdvanced(file, undefined, new Uint8Array(32));
  assert.equal(String(root), 'bafybeihrp5suajfayt3kxcr3nhkaixijqi5nz5okhhb6haj5n2x44bjnam');
});

test('old 256 KiB and current 1 MiB roots remain independently readable', async () => {
  const manager = setup();
  const bytes = new Uint8Array(768 * 1024).fill(42);
  const data = await manager._processHeader(manager.context.getPubkeyRaw(), bytes.length, bytes, true);
  const legacy = await helia.unixfs(manager.dcNodeClient).addByteStream([data], {
    rawLeaves: false, leafType: 'file',
    chunker: chunker.fixedSize({ chunkSize: 256 * 1024 }),
    layout: layout.balanced({ maxChildrenPerNode: 174 }),
  });
  const [current, error] = await manager.addFileInLocal(new File([bytes], 'test.bin'), '');
  assert.ifError(error);
  // Original dcapi relied on Helia's 1 MiB file defaults.
  const original = await helia.unixfs(manager.dcNodeClient).addByteStream([data], {
    rawLeaves: false, leafType: 'file', shardSplitThresholdBytes: 256 * 1024,
  });
  assert.equal(current, original.toString());
  assert.notEqual(current, legacy.toString());
  for (const cid of [legacy.toString(), current]) {
    assert.deepEqual(await manager.fetchFileFromDcContent(cid, ''), bytes);
  }
});

test('the legacy dcsdk root with 175 leaves is readable without rewriting the CID', async () => {
  const manager = setup();
  const size = 174 * 262144 + 1 - 32;
  const header = await manager._processHeader(new Uint8Array(32), size, new Uint8Array(), true);
  const block = new Uint8Array(262144);
  async function* source() {
    yield header;
    for (let left = size; left > 0; left -= block.length) yield block.subarray(0, left);
  }
  const root = await helia.unixfs(manager.dcNodeClient).addByteStream(source(), {
    cidVersion: 1, rawLeaves: false, leafType: 'file',
    chunker: chunker.fixedSize({ chunkSize: 262144 }),
    layout: layout.balanced({ maxChildrenPerNode: 174 }),
  });
  const id = 'bafybeigalbv2ke5xhyamnga4nqfkydwo46ucxusr7tlrpazqmnlp4milke';
  assert.equal(root.toString(), id);
  manager.dcNodeClient.blockstore.put = async () => assert.fail('unexpected reimport');
  const bytes = await manager.fetchFileFromDcContent(id, '');
  assert.equal(bytes.length, size);
  assert.equal(bytes.some(b => b !== 0), false);
});

test('a timed-out single-block root retries with a full block budget', async t => {
  const manager = setup();
  const [id, error] = await manager.addFileInLocal(new File([new Uint8Array((1 << 20) - 32)], 'one'), '');
  assert.ifError(error);
  const store = manager.dcNodeClient.blockstore;
  const get = store.get.bind(store);
  store.has = async () => false;
  let attempts = 0;
  store.get = async function* (cid, { signal }) {
    if (++attempts === 1) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return;
    }
    yield* get(cid);
  };
  const deadlines = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms >= 5000) deadlines.push(ms);
    return schedule(fn, 0, ...args);
  });
  await manager.prefetchFileDag(CID.parse(id), new AbortController().signal);
  assert.equal(attempts, 2);
  assert.deepEqual(deadlines, [5000, 25000]);
});

test('targeted downloads report each new network block once and reuse the cache', async () => {
  const manager = setup();
  const data = new Uint8Array(2 << 20).fill(33);
  const [cid, error] = await manager.addFileInLocal(new File([data], 'data'), '');
  assert.ifError(error);
  const store = manager.dcNodeClient.blockstore;
  let probes = 0;
  manager.dcNodeClient.libp2p = {
    async dialProtocol() {
      probes++;
      throw Object.assign(new Error('old builder'), { name: 'UnsupportedProtocolError' });
    },
  };
  const local = new Set();
  const received = [];
  const reads = [];
  store.has = async id => local.has(String(id));
  store.createSession = (id, options) => {
    assert.deepEqual(options.providers, ['builder']);
    return {
      async *get(block) {
        reads.push(String(block));
        yield* store.get(block);
        local.add(String(block));
      },
      close() {},
    };
  };
  manager.dc = {
    acquireForegroundTransport: async () => () => {},
    connectToPeerWithAddr: async () => 'builder',
  };
  const fetch = () => manager.getFileFromDcWithPeerAddr(cid, '', 'builder', {
    onBlockReceived: id => received.push(id),
  });
  assert.deepEqual(await fetch(), [data, null]);
  assert.equal(probes, 1);
  assert.equal(received[0], cid);
  assert.ok(received.length > 1);
  assert.equal(new Set(received).size, reads.length);
  const count = reads.length;
  assert.deepEqual(await fetch(), [data, null]);
  assert.equal(reads.length, count);
  assert.equal(received.length, count);
});

test('cancelling a cache read never deletes a valid block or starts a network retry', async () => {
  const manager = setup();
  const [cid] = await manager.addFileInLocal(new File(['cached'], 'test'), '');
  const controller = new AbortController();
  const store = manager.dcNodeClient.blockstore;
  let deletes = 0, sessions = 0;
  store.get = async function* () {
    controller.abort();
    throw controller.signal.reason;
  };
  store.delete = async () => { deletes++; };
  store.createSession = () => { sessions++; };
  await assert.rejects(manager.fetchFileFromDcContent(cid, '', false, controller.signal, 'builder'), /aborted/);
  assert.equal(deletes, 0);
  assert.equal(sessions, 0);
});

test('a late block received after cancellation does not report progress or return data', async () => {
  const manager = setup();
  const [cid] = await manager.addFileInLocal(new File(['late'], 'test'), '');
  const store = manager.dcNodeClient.blockstore;
  const controller = new AbortController();
  const received = [];
  store.has = async () => false;
  store.createSession = () => ({
    async *get(id) {
      controller.abort();
      yield* store.get(id);
    },
    close() {},
  });
  await assert.rejects(manager.fetchFileFromDcContent(cid, '', false, controller.signal, 'builder',
    id => received.push(id)), /aborted/);
  assert.deepEqual(received, []);
});

test('even an empty single file includes the ownership header checked by dcnode', async () => {
  const manager = setup();
  const [id, error] = await manager.addFileInLocal(new File([], 'empty'), '');
  assert.ifError(error);
  const bytes = Buffer.concat(await Array.fromAsync(helia.unixfs(manager.dcNodeClient).cat(CID.parse(id))));
  assert.equal(bytes.length, 32);
  assert.equal(bytes.subarray(0, 10).toString(), '$$dcfile$$');
  assert.equal(bytes.readBigUInt64BE(24), 0n);
  assert.deepEqual(await manager.fetchFileFromDcContent(id, ''), new Uint8Array());
});

test('builder returns verified blocks directly and resumes from cached children', async () => {
  const source = setup(), dest = setup();
  const data = new Uint8Array(2 << 20).fill(21);
  const [id] = await source.addFileInLocal(new File([data], 'index.html'), '');
  const received = [];
  dest.dcNodeClient.libp2p = {
    async dialProtocol(peer, protocol) {
      assert.equal(protocol, '/jsbuilder/block/1.0.0');
      let key;
      return {
        send(req) {
          assert.equal(req[0], req.length - 1);
          key = CID.decode(req.subarray(1));
          received.push(String(key));
          return true;
        },
        close() {}, abort() {},
        async *[Symbol.asyncIterator]() {
          yield Uint8Array.of(0);
          yield* source.dcNodeClient.blockstore.get(key);
        },
      };
    },
  };
  const fetch = () => dest.fetchFileFromDcContent(id, '', false, undefined, 'peer');
  assert.deepEqual(await fetch(), data);
  assert.equal(received[0], id);
  assert.ok(received.length > 1);
  const first = received.length;
  assert.deepEqual(await fetch(), data);
  assert.equal(received.length, first);
});

test('direct protocol rejects corrupt data, missing blocks, oversized frames and truncation', async () => {
  const cid = CID.parse('bafybeibqnljewduzjq45nfvi2gtafl5rb2wpgaqh3ijyj56olgxlqdjcl4');
  for (const [response, expected] of [
    [Uint8Array.of(0, 1), /hash mismatch/],
    [Uint8Array.of(1), builderBlock.MissingBuilderBlock],
    [new Uint8Array((2 << 20) + 2), /oversized/],
    [new Uint8Array(), /incomplete/],
  ]) {
    const node = { dialProtocol: async () => ({
      send: () => true, close() {}, abort() {},
      async *[Symbol.asyncIterator]() { yield response; },
    }) };
    await assert.rejects(builderBlock.readBuilderBlock(node, 'peer', cid, new AbortController().signal), expected);
  }
});

test('direct stream abort releases a stalled block read', async () => {
  const cid = CID.parse('bafybeibqnljewduzjq45nfvi2gtafl5rb2wpgaqh3ijyj56olgxlqdjcl4');
  const controller = new AbortController();
  let aborted = false;
  const node = { dialProtocol: async () => ({
    send: () => true, close() {}, abort() { aborted = true; },
    async *[Symbol.asyncIterator]() { controller.abort(); },
  }) };
  await assert.rejects(builderBlock.readBuilderBlock(node, 'peer', cid, controller.signal));
  assert.equal(aborted, true);
});

test('verified builder fetch repairs a readable but corrupt cache entry', async () => {
  const manager = setup();
  const [id] = await manager.addFileInLocal(new File(['hello'], 'file'), '');
  const cid = CID.parse(id);
  const store = manager.dcNodeClient.blockstore;
  const [original] = await Array.fromAsync(store.get(cid));
  const bad = original.slice();
  bad[bad.length - 3] ^= 1;
  await store.put(cid, bad);
  let repairs = 0;
  store.delete = async () => { repairs++; };
  store.createSession = () => ({
    async *get(key) {
      await store.put(key, original);
      yield original;
    },
    close() {},
  });
  const data = await manager.fetchFileFromDcContent(id, '', false, undefined, 'builder');
  assert.equal(new TextDecoder().decode(data), 'hello');
  assert.equal(repairs, 1);
});

test('a missing child stops scheduling the rest of a builder DAG', async () => {
  const source = setup(), dest = setup();
  const payload = new Uint8Array(8 * (1 << 20));
  for (let i = 0; i < 8; i++) payload[i * (1 << 20)] = i;
  const [id] = await source.addFileInLocal(new File([payload], 'file'), '');
  const [root] = await Array.fromAsync(source.dcNodeClient.blockstore.get(CID.parse(id)));
  await dest.dcNodeClient.blockstore.put(CID.parse(id), root);
  let calls = 0;
  dest.dcNodeClient.libp2p = { async dialProtocol() {
    calls++;
    return {
      send: () => true, close() {}, abort() {},
      async *[Symbol.asyncIterator]() { yield Uint8Array.of(1); },
    };
  } };
  await assert.rejects(dest.fetchFileFromDcContent(id, '', false, undefined, 'builder'), /missing block/);
  assert.ok(calls <= 3, 'requested ' + calls + ' blocks');
});

test('cancel releases the foreground even if a pending dial ignores abort', async () => {
  const manager = setup();
  const abort = new AbortController();
  let released = false;
  manager.dc = {
    acquireForegroundTransport: async () => () => { released = true; },
    connectToPeerWithAddr: async () => 'builder',
  };
  const dial = Promise.withResolvers();
  const started = Promise.withResolvers();
  manager.dcNodeClient.libp2p = { dialProtocol() { started.resolve(); return dial.promise; } };
  const result = manager.getFileFromDcWithPeerAddr(
    'bafybeibqnljewduzjq45nfvi2gtafl5rb2wpgaqh3ijyj56olgxlqdjcl4', '', 'builder', { signal: abort.signal },
  );
  await started.promise;
  abort.abort();
  await new Promise(resolve => setImmediate(resolve));
  const freed = released;
  let closed = false;
  dial.resolve({ abort() { closed = true; } });
  await result;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, true);
  assert.equal(freed, true);
});

test('builder source only completes on a successful close frame', async () => {
  const { DcUtil } = load('common/dcutil.ts', {
    './abort': load('common/abort.ts'),
    'uint8arraylist': { Uint8ArrayList },
    '../util/utils': { getPeerIdString: () => null },
    '../implements/file/streamwriter': { StreamWriter: class { async write() {} } },
    '../proto/oidfetch_proto': { oidfetch: { pb: {
      InitReply: class { static encode() { return { finish: () => new Uint8Array() }; } },
      ErrorInformRequest: { decode: bytes => ({ error: bytes.length ? 'failed' : '' }) },
    } } },
    './define': {
      dial_timeout: 100, transfer_stream_open_timeout: 100,
      transfer_stream_close_timeout: 100, transfer_stream_first_chunk_timeout: 30,
      transfer_stream_write_timeout: 100, transfer_stream_idle_timeout: 30,
    },
  });
  const dc = new DcUtil({});
  const handshake = Uint8Array.of(0, 0, 1, 0, 0, 0, 0);
  const done = Uint8Array.of(3, 0, 1, 0, 0, 0, 0);
  const failure = Uint8Array.of(3, 0, 1, 0, 0, 0, 1, 1);
  const transfer = (frames, requireCompletion = true) => {
    const stream = {
      async close() {}, abort() {},
      async *[Symbol.asyncIterator]() {
        yield* frames;
      },
    };
    const p2p = { dial: async () => ({ newStream: async () => stream }) };
    return dc.createTransferStream(p2p, {}, {}, 1, 'source', { requireCompletion });
  };
  await transfer([handshake, done]);
  await transfer([handshake], false);
  await assert.rejects(transfer([handshake]), /completion/i);
  await assert.rejects(transfer([handshake, failure]), /failed/);
  await assert.rejects(transfer([done]), /handshake/i);
  await assert.rejects(transfer([new Promise(() => {})]), /timed out/);
});

test('directories match dcsdk across nested, empty, and multi-block entries', async () => {
  const manager = setup();
  const files = {
    'data.bin': new Uint8Array((2 << 20) + 1),
    'sub/空.txt': new Uint8Array(),
    'sub/source.txt': 'DC\n',
    'upload-info': 'root-prefix',
  };
  const list = manager.createCustomFileList(files);
  const [id, error] = await manager.addFolderInLocal(list, '');
  assert.ifError(error);
  assert.equal(id, 'bafybeihnmatzb4rkq3oieacc2j7hdn3wozuvnp6l62pzeoryxozcn4ax5y');
  assert.deepEqual(await manager.countDirectoryBlocks(CID.parse(id)), [10, 2097744]);
  const reversed = manager.createCustomFileList(new Map(Object.entries(files).reverse()), 'other');
  assert.deepEqual(await manager.addFolderInLocal(reversed, ''), [id, null]);
  const fs = helia.unixfs(manager.dcNodeClient);
  for (const [path, content] of Object.entries(files)) {
    const bytes = Buffer.concat(await Array.fromAsync(fs.cat(CID.parse(id), { path })));
    assert.deepEqual(bytes, Buffer.from(content));
  }
});

test('legacy raw-leaf directory still resolves at the original CID', async () => {
  const manager = setup();
  const fs = helia.unixfs(manager.dcNodeClient);
  const payload = new Uint8Array(768 * 1024);
  const owner = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(32)));
  let root;
  for await (const entry of fs.addAll([
    { path: 'dir/data.bin', content: payload },
    { path: 'dir/dc_ownuser', content: owner },
  ], { rawLeaves: true, chunker: chunker.fixedSize({ chunkSize: 1 << 20 }) })) {
    if (entry.path === 'dir') root = entry.cid;
  }
  assert.equal(String(root), 'bafybeieq7ftqlqk5kgd7t7z7wq7fomoe4v2xbyj2g57wnmhmzpaurgunku');
  const bytes = Buffer.concat(await Array.fromAsync(fs.cat(root, { path: 'data.bin' })));
  assert.deepEqual(bytes, Buffer.from(payload));
});

test('rejects duplicate or unrelated folder paths instead of silently losing files', async () => {
  const manager = setup();
  const [a] = manager.createCustomFileList({ 'a': 'a' }, 'first');
  const [b] = manager.createCustomFileList({ 'b': 'b' }, 'second');
  for (const files of [[a, a], [a, b]]) {
    const [id, error] = await manager.addFolderInLocal(files, '');
    assert.equal(id, null);
    assert.match(error.message, /folder path/);
  }
});

function uploadFixture(call) {
  const types = load('common/types/types.ts');
  const utils = {
    getPeerIdString: () => 'peer',
    mergeUInt8Arrays: (a, b) => new Uint8Array([...a, ...b]),
    uint32ToLittleEndianBytes: () => new Uint8Array(4),
    uint64ToLittleEndianBytes: () => new Uint8Array(8),
  };
  class Request {
    static encode() { return { finish: () => new Uint8Array() }; }
  }
  const pb = {
    StoreFolderRequest: Request,
    StoreFolderReply: { decode: status => ({ status, receivecount: 0 }) },
    StroeFileRequest: Request,
    StroeFileReply: { decode: status => ({ status, receivesize: 0 }) },
  };
  const client = load('implements/file/client.ts', {
    '../../common/error': load('common/error.ts'),
    '../../common/types/types': types,
    '../../util/utils': utils,
    '../../proto/dcnet_proto': { dcnet: { pb } },
    'grpc-libp2p-client': { Libp2pGrpcClient: class { constructor(_, __, token) { this.token = token; } Call = call; } },
  });
  const { FileManager } = load('implements/file/manager.ts', {
    './client': client,
    '../../common/types/types': types,
    '../../common/abort': load('common/abort.ts'),
    '../../common/dcutil': { BrowserType: { File: 1 } },
    '../../util/utils': utils,
    '@helia/unixfs': { unixfs: () => ({ stat: async () => ({ dagSize: 32 }) }) },
  });
  const manager = new FileManager(
    { _getNodeAddr: async () => 'addr', createTransferStream: async () => {} },
    { client: { p2pNode: {} }, nodeAddr: 'addr' },
    { getBlockHeight: async () => 12 }, {},
    { getPubkeyRaw: () => new Uint8Array(32), sign: async () => new Uint8Array(64) },
  );
  Object.assign(manager.connectedDc.client, {
    peerAddr: 'addr', token: 'old',
    async ClearToken() { this.token = ''; },
    async GetToken() { return this.token = 'new'; },
  });
  Object.assign(manager.context, {
    publicKey: { string: () => 'key' }, appInfo: { appId: 'host' }, connectedDc: manager.connectedDc,
  });
  manager.importFolder = async files => files[0];
  manager.countDirectoryBlocks = async () => [1, 32];
  manager.isAccessPeerIdBinded = async () => true;
  manager._uploadLargeFileAdvanced = async () => 'cid';
  return manager;
}

for (const code of [4, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 99]) {
  test(`StoreFile status ${code} never counts as upload progress`, async () => {
    const manager = uploadFixture(async (_, __, ___, ____, data) => {
      data(3);
      data(code);
      data(5);
    });
    const events = [];
    const [cid, error] = await manager.addFile({ size: 1 }, '', (...args) => events.push(args));
    assert.equal(cid, null);
    assert.ok(error instanceof Error);
    assert.equal(events.length, 2);
    assert.ok(events[1][0] >= 3);
    assert.equal(events[1][2], error);
    if (code === 16) assert.match(error.message, /空间预占/);
  });
}

test('a quota rejection after addFile returned the CID still reaches the caller', async () => {
  let deliver, end;
  const manager = uploadFixture((_, __, ___, ____, data) => {
    deliver = data;
    data(3);
    return new Promise(resolve => { end = resolve; });
  });
  const events = [];
  assert.deepEqual(await manager.addFile({ size: 1 }, '', (...args) => events.push(args)), ['cid', null]);
  deliver(16);
  end();
  assert.equal(events[1][0], 3);
  assert.match(events[1][2].message, /空间预占/);
});

test('a stream ending without confirmation reports a failure', async () => {
  const manager = uploadFixture(async () => {});
  const [cid, error] = await manager.addFile({ size: 1 }, '', () => {});
  assert.equal(cid, null);
  assert.match(error.message, /未收到节点确认/);
});

test('an upload acknowledged before addFile returns succeeds', async () => {
  const manager = uploadFixture(async (_, __, ___, ____, data) => { data(3); data(5); });
  const events = [];
  assert.deepEqual(await manager.addFile({ size: 1 }, '', s => events.push(s)), ['cid', null]);
  assert.deepEqual(events, [2, 0]);
});

test('consecutive folder uploads wait for terminal confirmation and release both streams', async () => {
  const signals = [];
  const transfers = [];
  let confirm;
  const manager = uploadFixture(async (_, __, ___, ____, data, source, end, fail, context) => {
    signals.push(context.signal);
    data(3);
    data(3);
    await new Promise(resolve => { confirm = () => { data(5); resolve(); }; });
  });
  manager.dc.createTransferStream = async (...args) => transfers.push(args[5].signal);
  for (const cid of ['first', 'second']) {
    const events = [];
    let settled = false;
    const result = manager.addFolder([cid], '', s => events.push(s)).then(value => {
      settled = true;
      return value;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert.deepEqual(events, [2, 2]);
    confirm();
    assert.deepEqual(await result, [cid, null]);
    assert.deepEqual(events, [2, 2, 0]);
    assert.ok(signals.at(-1).aborted && transfers.at(-1).aborted);
  }
  assert.equal(transfers.length, 2);
});

test('second folder upload refreshes a rejected token only before admission', async () => {
  const calls = [];
  const manager = uploadFixture(async function (_, __, ___, ____, data, source, end, fail) {
    calls.push(this.token);
    if (calls.length === 2) return fail(new Error('invalid token'));
    data(5);
  });
  assert.deepEqual(await manager.addFolder(['first'], '', () => {}), ['first', null]);
  assert.deepEqual(await manager.addFolder(['second'], '', () => {}), ['second', null]);
  assert.deepEqual(calls, ['old', 'old', 'new']);
});

for (const [name, replies, reason, expected] of [
  ['busy', [], 'file transfer busy, retry later', /file transfer busy/],
  ['pending', [], 'a newer file registration is already pending', /already pending/],
  ['incomplete', [3], '', /未收到节点确认/],
  ['late refusal', [3], 'invalid token', /invalid token/],
  ['failed quota', [3, 10], '', /存储空间不足/],
]) {
  test('folder upload rejects without replay: ' + name, async () => {
    let calls = 0;
    const manager = uploadFixture(async (_, __, ___, ____, data, source, end, fail) => {
      calls++;
      replies.forEach(data);
      if (reason) fail(new Error(reason));
    });
    const [cid, error] = await manager.addFolder(['folder'], '', () => {});
    assert.equal(cid, null);
    assert.match(error.message, expected);
    assert.equal(calls, 1);
  });
}
