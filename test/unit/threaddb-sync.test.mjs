import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { Key } from 'interface-datastore';
import * as dagCBOR from '@ipld/dag-cbor';

// Execute the shipped methods with controlled storage/network dependencies.
// Loading the full SDK in Node also starts browser-only transport dependencies.
const sourceFiles = {
  DC: '../../dc.ts', DB: 'db/db.ts', Network: 'net/net.ts', JsonPatcher: 'common/json-patcher.ts',
  Dispatcher: 'common/dispatcher.ts', Connector: 'core/app.ts',
  IDBDatastoreAdapter: 'common/idbstore-adapter.ts', DsHeadBook: 'lsstoreds/headbook.ts',
  TransformedTransaction: 'common/transformed-datastore.ts',
  DatabaseModule: '../../modules/database-module.ts',
  DBManager: 'dbmanager.ts', DBClient: 'dbclient.ts', DBGrpcClient: 'net/grpcClient.ts',
};
const variants = [
  ['source', (name) => new URL('../../lib/implements/threaddb/' + sourceFiles[name], import.meta.url)],
];
if (process.env.DCAPI_TEST_BUILDS === '1') {
  variants.push(
    ['esm', () => new URL('../../dist/esm/index.js', import.meta.url)],
    ['cjs', () => new URL('../../dist/cjs/index.cjs', import.meta.url)],
  );
}
const parsed = new Map();
const quietConsole = { log() {}, debug() {}, warn() {}, error() {} };
const toThreadRecord = (record, tid, lid) => ({ value: () => record, threadID: () => tid, logID: () => lid });
const id = (value) => ({ toString: () => value, equals: (other) => other?.toString() === value });
const mutex = () => ({ async acquire() {}, release() {} });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

function methods(fileFor, className, names, dependencies = {}) {
  const file = fileFor(className).pathname;
  if (!parsed.has(file)) {
    parsed.set(file, ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
  }
  const ast = parsed.get(file);
  // External imports can be renamed by Rollup (e.g. Key vs. Key$1).
  // Bind the extracted methods by module identity, not generated suffixes.
  const modules = new Map([
    ['@ipld/dag-cbor', dagCBOR],
    ['interface-datastore', { Key }],
    ['multibase', { decode: dependencies.multibaseDecode }],
  ]);
  const importBindings = {};
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement)) {
      const module = modules.get(statement.moduleSpecifier.text);
      const bindings = statement.importClause?.namedBindings;
      if (module && bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) {
          importBindings[binding.name.text] = module[binding.propertyName?.text ?? binding.name.text];
        }
      }
    } else if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (!initializer || !ts.isCallExpression(initializer) || initializer.expression.text !== 'require') continue;
        const module = modules.get(initializer.arguments[0]?.text);
        if (module) importBindings[name.text] = module;
      }
    }
  }
  const cls = ast.statements.find((node) => ts.isClassDeclaration(node) && node.name.text === className);
  const dependencyAliases = {};
  const members = names.map((name) => {
    const member = cls.members.find((node) => node.name?.text === name);
    assert.ok(member, `${className}.${name} exists in ${file}`);
    // Rollup's numeric suffixes change when the bundle's dependencies change.
    const collectAliases = (node) => {
      if (ts.isIdentifier(node)) {
        const match = /^(.*)\$\d+$/.exec(node.text);
        if (match && Object.hasOwn(dependencies, match[1])) {
          dependencyAliases[node.text] = dependencies[match[1]];
        }
      }
      ts.forEachChild(node, collectAliases);
    };
    collectAliases(member);
    return member.getText(ast);
  });
  const compiled = ts.transpileModule(`class Subject { ${members.join('\n')} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
  }).outputText;
  return vm.runInNewContext(`${compiled}; Subject`, {
    Key, dagCBOR, decode: dagCBOR.decode, encode: dagCBOR.encode,
    dagCBOR__namespace: dagCBOR, threadsId: { ThreadID: { fromString: id } },
    AbortController, TextEncoder, TextDecoder, Uint8Array, Error, Promise, setTimeout, clearTimeout,
    console: quietConsole, CoreActionType: { Create: 0, Save: 1, Delete: 2 },
    newRecord: toThreadRecord,
    ...importBindings,
    ...dependencyAliases,
    ...dependencies,
  });
}

function memoryStore(Adapter) {
  const data = new Map();
  let failCommit = false;
  let invalidPath;
  const store = {
    location: 'test',
    async get(key) {
      const value = data.get(key.toString());
      if (!value) throw Object.assign(new Error('missing'), { code: 'ERR_NOT_FOUND' });
      return value;
    },
    async has(key) { return data.has(key.toString()); },
    async *query(query) {
      for (const [path, value] of data) {
        if (!query.prefix || path.startsWith(query.prefix)) yield { key: new Key(path), value };
      }
    },
    db: {
      transaction() {
        const staged = new Map(data);
        let aborted = false;
        return {
          store: {
            async get(path) { return staged.get(path); },
            put(value, path) {
              if (path === invalidPath) throw new Error('uncloneable value');
              staged.set(path, value);
              return Promise.resolve();
            },
            delete(path) { staged.delete(path); return Promise.resolve(); },
          },
          done: new Promise((resolve) => setImmediate(resolve)).then(() => {
            if (failCommit || aborted) throw new Error('quota exceeded');
            data.clear();
            for (const [key, value] of staged) data.set(key, value);
          }),
          abort() { aborted = true; },
        };
      },
    },
  };
  const adapter = new Adapter();
  adapter.store = store;
  return {
    adapter, data,
    failCommits(value) { failCommit = value; },
    failOperationAt(path) { invalidPath = path; },
  };
}

const json = (value) => new TextEncoder().encode(JSON.stringify(value));
const readJSON = (value) => JSON.parse(new TextDecoder().decode(value));
const event = (timestamp, action, document, instanceID = 'app') => ({
  timestamp, collection: 'ai_chat_list', instanceID,
  async marshal() {
    return dagCBOR.encode({ t: timestamp, i: instanceID, c: 'ai_chat_list',
      op: { type: action, id: instanceID, patch: document ? json(document) : new Uint8Array() } });
  },
});

for (const [variant, fileFor] of variants) {
  test(`${variant} missing-log timeout reaches the retry handler`, async () => {
    const Client = methods(fileFor, 'DBGrpcClient', ['pushLogToPeer'], {
      setTimeout(fn) { queueMicrotask(fn); return 1; }, clearTimeout() {},
    });
    await assert.rejects(new Client().pushLogToPeer(id('t'), id('l'), {
      getLog() { return new Promise(() => {}); },
    }), /Getting log information timed out/);
  });

  test(`${variant} edge exchange distinguishes adjacent uint64 heads and empty replicas`, async () => {
    const local = 1n << 60n;
    let remote = local;
    const Long = { fromString: BigInt };
    const ThreadID = { fromBytes: () => id('t') };
    const Client = methods(fileFor, 'DBClient', ['exchangeEdges'], {
      Long, ThreadID, protobuf$1: { Long }, threadsId: { ThreadID },
      [variant === 'source' ? 'net_pb' : 'net$1']: { pb: { ExchangeEdgesRequest: class {} } },
      DBGrpcClient: class {
        async exchangeEdges() { return { edges: [{ threadID: [1], headsEdge: remote }] }; }
      },
    });
    const client = new Client();
    client.client = { p2pNode: {} };
    client.localEdges = async () => ({ addrEdge: 0n, headsEdge: local });
    const calls = [];
    client.scheduleUpdateRecords = async () => calls.push('pull');
    client.pushLogsHeadToPeer = async () => calls.push('push');
    for (remote of [local, local + 1n, 0n]) {
      await client.exchangeEdges([{ toBytes: () => [1] }]);
    }
    assert.deepEqual(calls, ['pull', 'push', 'push']);
  });

  test(`${variant} browser releases transport before history transfer and requires a second ACK`, async () => {
    for (const mode of ['success', 'retry failed', 'fork']) {
      let held = false;
      const calls = [];
      const record = { cid: () => id('child') };
      const DBClient = methods(fileFor, 'DBClient', ['pushRecordToPeer'], {
        BrowserType: { Record: 3 },
        DBGrpcClient: class {
          async pushRecordToPeer(_tid, _lid, rec, counter) {
            assert.equal(held, true);
            assert.equal(rec, record);
            assert.equal(counter, 3);
            calls.push('push');
            if (mode === 'fork') throw new Error('fork');
            if (calls.length === 1) throw new Error('record history transfer required');
            if (mode === 'retry failed') throw new Error(mode);
          }
        },
      });
      const client = new DBClient();
      client.client = { p2pNode: {} };
      client.dc = {
        async acquireBackgroundTransport() {
          assert.equal(held, false);
          held = true;
          return () => { held = false; };
        },
        async createTransferStream(_node, _store, _addr, type, oid) {
          assert.equal(held, false);
          assert.equal(type, 3);
          assert.equal(oid, 'child');
          calls.push('transfer');
        },
      };
      const result = client.pushRecordToPeer(id('t'), id('l'), record, 3);
      if (mode === 'success') await result;
      else await assert.rejects(result, new RegExp(mode));
      assert.deepEqual(calls, mode === 'fork' ? ['push'] : ['push', 'transfer', 'push']);
      assert.equal(held, false);
    }
  });

  test(`${variant} push worker clears each new thread marker and stops when idle`, async () => {
    const Network = methods(fileFor, 'Network', ['pushRecord', 'queuePush', 'insertPush', 'startPushWorker']);
    const net = new Network();
    net.pushQueue = new Map();
    net.pushKeys = new Set();
    const marked = [], sent = [];
    net.logstore = { headBook: { async acknowledgePush() {} }, metadata: { async putString(tid) { marked.push(String(tid)); } } };
    net._doPushRecord = async (tid, _lid, _rec, counter) => sent.push(String(tid) + counter);
    for (const tid of ['a','b']) {
      await net.pushRecord(id(tid), id('l'), { cid: () => id('first') }, 1);
      await net.pushRecord(id(tid), id('l'), { cid: () => id('second') }, 2);
    }
    await tick();
    assert.deepEqual(marked, ['a','b']);
    assert.deepEqual(sent, ['a1','a2','b1','b2']);
    assert.equal(net.pushWorkerStarted, false);
  });

  test(`${variant} recovered logs rotate and retries stay ahead of children`, async () => {
    let now = 0;
    const Network = methods(fileFor, 'Network', ['queuePush', 'insertPush', 'startPushWorker'], {
      Date: { now: () => now }, setTimeout(fn, ms) { now += ms; queueMicrotask(fn); },
    });
    const n = new Network();
    n.pushQueue = new Map();
    n.pushKeys = new Set();
    n.logstore = { headBook: { async acknowledgePush() {} }, metadata: { async putString() {} } };
    const sent = [];
    n._doPushRecord = async (_tid, lid, _r, counter) => {
      sent.push(String(lid) + counter);
      if (sent.length === 1) throw new Error('retry');
    };
    for (const lid of ['a', 'b']) {
      for (const i of [3, 1, 2]) n.queuePush(id('t'), id(lid), id(lid + i), i, {});
    }
    n.startPushWorker();
    await tick();
    assert.deepEqual(sent, ['a1', 'b1', 'b2', 'b3', 'a1', 'a2', 'a3']);
    assert.equal(now, 500);
    assert.equal(n.pushKeys.size, 0);
    assert.equal(n.pushQueue.size, 0);
  });

  test(`${variant} concurrent appenders sharing a head publish a single chain`, async () => {
    const bothSigning = deferred();
    let signed = 0;
    const Network = methods(fileFor, 'Network', ['createRecord', 'newRecord', 'currentHead', 'withThreadWriteLock'], {
      SymmetricKey: { fromSymKey: key => key },
      async CreateEvent(_store, body) { return { cid: () => id(body), data: () => json(body) }; },
      async CreateRecord(_store, { block, prev }) {
        signed++;
        if (signed === 2) bothSigning.resolve();
        await bothSigning.promise;
        return { cid: () => id(block.cid() + '-' + prev), prevID: () => prev };
      },
    });
    const original = { id: id('base'), counter: 7 };
    let head = original;
    const pushed = [];
    function writer() {
      const net = new Network();
      net.context = { publicKey: {} };
      net.server = {};
      net.getConnectorProtected = () => [null, true];
      net.getOrCreateLog = async () => ({ id: id('log'), head: original });
      net.getMutexForThread = mutex;
      net.bstore = { async put() {} };
      net.logstore = {
        keyBook: { async serviceKey() { return {}; }, async readKey() { return {}; } },
        headBook: {
          async heads() { return [head]; },
          async setHead(_tid, _lid, next, expected, queuePush) {
            assert.equal(queuePush, true);
            if (expected && (String(expected.id) !== String(head.id) || expected.counter !== head.counter)) {
              throw Object.assign(new Error('head changed'), { code: 'HEAD_CONFLICT' });
            }
            head = next;
          },
        },
      };
      net.pushRecord = async (_tid, _lid, record, counter) => {
        pushed.push({ cid: String(record.cid()), prev: String(record.prevID()), counter });
      };
      return net;
    }
    await Promise.all([writer().createRecord(id('thread'), 'A'), writer().createRecord(id('thread'), 'B')]);
    assert.deepEqual(pushed.map(({ prev, counter }) => [prev, counter]), [['base', 8], [pushed[0].cid, 9]]);
    assert.equal(String(head.id), pushed[1].cid);
    assert.equal(signed, 3, 'the losing writer re-signs once and only publishes its committed record');
  });

  test(`${variant} failed appends release the writer lock and publish only after a successful commit`, async () => {
    const Network = methods(fileFor, 'Network', ['createRecord', 'withThreadWriteLock']);
    const net = new Network();
    let acquired = 0;
    let released = 0;
    let pushed = 0;
    let commits = 0;
    let validationError = new Error('invalid document');
    let commitError;
    net.getMutexForThread = () => ({ async acquire() { acquired++; }, release() { released++; } });
    net.context = { publicKey: {} };
    net.getConnectorProtected = () => [{ validateNetRecordBody: async () => validationError }, true];
    net.getOrCreateLog = async () => ({ id: id('log') });
    net.currentHead = async () => ({ id: id('parent'), counter: 9 });
    net.newRecord = async () => ({ cid: () => id('child') });
    net.logstore = { headBook: { setHead: async () => { commits++; if (commitError) throw commitError; } } };
    net.server = {};
    net.pushRecord = async () => { pushed++; };
    const append = () => net.createRecord(id('thread'), {});
    await assert.rejects(append(), /invalid document/);
    assert.equal(commits, 0);
    validationError = undefined;
    commitError = new Error('quota exceeded');
    await assert.rejects(append(), /quota exceeded/);
    commitError = Object.assign(new Error('competing writer'), { code: 'HEAD_CONFLICT' });
    await assert.rejects(append(), /head changed/);
    assert.equal(commits, 4);
    assert.equal(pushed, 0);
    commitError = undefined;
    await append();
    assert.equal(pushed, 1);
    assert.equal(acquired, 4);
    assert.equal(released, acquired);
  });

  test(`${variant} record fetch reaches the RPC transport using the package bindings`, async () => {
    const bytes = new Uint8Array([1, 2]);
    const proto = { pb: {
      GetRecordsRequest: { encode: () => ({ finish: () => bytes }) },
      GetRecordsReply: { decode: data => { assert.equal(data, bytes); return { logs: [] }; } },
    } };
    let calls = 0;
    const paused = new Error("getting local records: committed index scan paused; retry this page");
    const failures = [];
    const delays = [];
    class Transport {
      async unaryCall(method, payload) {
        assert.equal(method, '/net.pb.Service/GetRecords');
        assert.equal(payload, bytes);
        calls++;
        if (failures.length) throw failures.shift();
        return bytes;
      }
    }
    const Client = methods(fileFor, 'DBGrpcClient', ['getRecordsFromPeer'], {
      setTimeout(fn, delay) { delays.push(delay); fn(); },
      [variant === 'source' ? 'net_pb' : 'net$1']: proto,
      ...(variant === 'cjs' ? { grpcLibp2pClient: { Libp2pGrpcClient: Transport } } : { Libp2pGrpcClient: Transport }),
    });
    const client = new Client();
    client.client = {};
    assert.deepEqual(Object.keys(await client.getRecordsFromPeer({}, {})), []);
    assert.equal(calls, 1);
    failures.push(paused, paused);
    await client.getRecordsFromPeer({}, {});
    assert.equal(calls, 4);
    assert.deepEqual(delays, [50, 100]);
    failures.push(new Error("record offset is outside the committed log history"));
    await assert.rejects(client.getRecordsFromPeer({}, {}), /outside/);
    assert.equal(calls, 5);
    failures.push(paused, paused, paused, paused);
    await assert.rejects(client.getRecordsFromPeer({}, {}), /paused/);
    assert.equal(calls, 9);
  });

  test(`${variant} head, sequence checkpoint and edge invalidation commit conditionally together`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const { adapter, data, failOperationAt } = memoryStore(Adapter);
    const bookType = methods(fileFor, 'DsHeadBook', ['setHead', 'setHeads', 'invalidateEdge'], {
      dsThreadKey: (tid, base) => base.child(new Key(String(tid))),
      dsLogKey: (tid, lid, base) => base.child(new Key(String(tid))).child(new Key(String(lid))),
      hbBase: new Key('/heads'), hbEdge: new Key('/edge'), tmetaBase: new Key('/thread/meta'),
      serializeHeadBookRecord: ({ heads }) => JSON.stringify({ heads: Array.from(heads, h => ({ ...h, id: String(h.id) })) }),
      deserializeHeadBookRecord: JSON.parse,
    });
    const book = new bookType();
    book.ds = adapter;
    const head = (cid, counter) => ({ id: { ...id(cid), bytes: json(cid) }, counter });
    const original = head('original', 9999);
    const committed = head('winner', 10000);
    const write = (value, expected) => book.setHead('t', 'writer', value, expected);
    await write(original);
    data.set('/edge/t', json('previous edge'));
    const point = '/thread/meta/t/writer/10000';
    failOperationAt(point);
    await assert.rejects(write(committed, original), /uncloneable/);
    assert.equal(readJSON(data.get('/heads/t/writer')).heads[0].id, 'original');
    assert.equal(readJSON(data.get('/edge/t')), 'previous edge');
    failOperationAt(undefined);
    await write(committed, original);
    assert.equal(readJSON(data.get(point)), 'winner');
    assert.equal(data.has('/edge/t'), false);
    for (const stale of [head('sibling', 10000), head('winner', 9999), { counter: 0 }]) {
      await assert.rejects(write(head('loser', 10000), stale), { code: 'HEAD_CONFLICT' });
    }
    assert.equal(readJSON(data.get(point)), 'winner');
    assert.equal(readJSON(data.get('/heads/t/writer')).heads[0].id, 'winner');
    const Txn = methods(fileFor, 'TransformedTransaction', ['commit']);
    const txn = new Txn();
    txn.transform = { convert: k => new Key('/namespace').child(k) };
    const validate = () => {};
    txn.txn = { async commit(check) {
      assert.equal(check.key.toString(), '/namespace/head');
      assert.equal(check.additionalKeys[0].toString(), '/namespace/revision');
      assert.equal(check.validate, validate);
    } };
    await txn.commit({ key: new Key('/head'), additionalKeys: [new Key('/revision')], validate });
  });

  test(`${variant} persistent push entries follow the local head transaction and exact ACK`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const { adapter, data, failOperationAt } = memoryStore(Adapter);
    const Book = methods(fileFor, 'DsHeadBook',
      ['setHead', 'setHeads', 'invalidateEdge', 'pendingPushes', 'pendingHeads', 'pendingApplications', 'acknowledgeApplication', 'acknowledgePush', 'withTransaction', 'clearHeads'], {
        dsThreadKey: (tid, base) => base.child(new Key(String(tid))),
        dsLogKey: (tid, lid, base) => base.child(new Key(String(tid))).child(new Key(String(lid))),
        hbBase: new Key('/heads'), hbEdge: new Key('/edge'), pushBase: new Key('/push'), applyBase: new Key('/apply'),
        serializeHeadBookRecord: JSON.stringify, deserializeHeadBookRecord: JSON.parse,
      });
    const open = () => Object.assign(new Book(), { ds: adapter });
    const book = open();
    const first = { id: 'first', counter: 1 }, second = { id: 'second', counter: 2 };
    const append = () => book.setHead('t', 'writer', first, { counter: 0 }, true, true);
    failOperationAt('/push/t/writer/first');
    await assert.rejects(append(), /uncloneable/);
    assert.equal(data.has('/heads/t/writer'), false);
    failOperationAt('/apply/t/writer/first');
    await assert.rejects(append(), /uncloneable/);
    assert.equal(data.has('/heads/t/writer'), false);
    assert.equal(data.has('/push/t/writer/first'), false);
    failOperationAt(undefined);
    await append();
    await assert.rejects(book.setHead('t', 'writer', { id: 'fork', counter: 1 }, { counter: 0 }, true), { code: 'HEAD_CONFLICT' });
    await book.setHead('t', 'writer', second, first, true, true);
    await book.setHead('t', 'remote', first, { counter: 0 });
    await book.setHead('other', 'writer', first, { counter: 0 }, true);
    const reopened = open();
    const list = async tid => Array.from(await reopened.pendingPushes(tid), entry => entry.head.id);
    assert.deepEqual(await list('t'), ['first', 'second']);
    await reopened.acknowledgePush('t', 'writer', 'first');
    await reopened.acknowledgePush('t', 'writer', 'first');
    assert.deepEqual(await list('t'), ['second']);
    const unapplied = async () => Array.from(await reopened.pendingApplications('t'), entry => entry.head.id);
    assert.deepEqual(await unapplied(), ['first', 'second']);
    await reopened.acknowledgeApplication('t', 'writer', 'second');
    assert.deepEqual(await unapplied(), ['first']);
    assert.deepEqual(await list('t'), ['second']);
    await reopened.clearHeads('t', 'writer');
    assert.deepEqual(await unapplied(), []);
    assert.deepEqual(await list('t'), []);
    assert.deepEqual(await list('other'), ['first']);
  });

  test(`${variant} reopening replays original CIDs once and retains unconfirmed pushes`, async () => {
    const first = deferred(), working = deferred();
    let now = 0, online = false;
    const pending = new Map([['a', 1], ['b', 2]]);
    const sent = [], loaded = [];
    const Network = methods(fileFor, 'Network', ['resumePendingPushes', 'restorePendingPushes', 'startPushWorker', 'queuePush', 'insertPush'], {
      SymmetricKey: { fromSymKey: key => key },
      async GetRecord(_dag, cid, _key, local) {
        assert.equal(local, true);
        loaded.push(String(cid));
        return { cid: () => cid };
      },
      Date: { now: () => now }, setTimeout(fn, ms) { now += ms; queueMicrotask(fn); },
    });
    function reopen() {
      const n = new Network();
      n.server = {};
      n.pushQueue = new Map();
      n.pushKeys = new Set();
      n.logstore = {
        keyBook: { async serviceKey() { return {}; } }, metadata: { async putString() {} },
        headBook: {
          async pendingPushes() {
            return Array.from(pending, ([cid, counter]) => ({ logId: 'log', head: { id: id(cid), counter } }));
          },
          async acknowledgePush(_tid, _lid, cid) { pending.delete(cid); },
        },
      };
      n._doPushRecord = async (_tid, _lid, rec) => {
        sent.push(String(rec.cid()));
        if (!online) throw new Error('offline');
        if (String(rec.cid()) === 'a') { working.resolve(); await first.promise; }
      };
      return n;
    }
    const resume = n => n.restorePendingPushes(id('t'), [{ id: id('log'), managed: true }]);
    await resume(reopen());
    await tick();
    assert.equal(pending.size, 2);
    assert.equal(sent.length, 12);
    online = true;
    const reconnected = reopen();
    const connector = {};
    reconnected.context = { publicKey: {} };
    reconnected.getConnector = () => [connector, true];
    reconnected.logstore.getThread = async () => ({ logs: [{ id: id('log'), managed: true }] });
    assert.equal(await reconnected.resumePendingPushes(id('t')), 2);
    await working.promise;
    assert.equal(await reconnected.resumePendingPushes(id('t')), 2);
    assert.equal(pending.size, 2);
    first.resolve();
    await tick();
    assert.deepEqual(sent.slice(12), ['a', 'b']);
    assert.deepEqual(loaded, ['a', 'b', 'a', 'b']);
    assert.equal(reconnected.pushKeys.size, 0);
    assert.equal(pending.size, 0);
    assert.equal(await reconnected.resumePendingPushes(id('t')), 0);
    reconnected.logstore.headBook.pendingPushes = async () => {
      reconnected.context.publicKey = {};
      return [{ logId: 'log', head: { id: id('late'), counter: 3 } }];
    };
    await assert.rejects(reconnected.resumePendingPushes(id('t')), /connection changed/);
    assert.equal(reconnected.pushKeys.size, 0);
  });

  test(`${variant} a failed local DB probe never starts a snapshot restore`, async () => {
    let restores = 0;
    const DC = methods(fileFor, 'DC', ['initUserDB', 'openUserDB'], {
      isExpectedThreadDBAbsence: err => err.message === 'db not found',
    });
    const dc = new DC();
    dc.assertInitialized = () => {};
    dc.auth = { refreshUserInfo: async () => [{ dbConfig: true }, null],
      decrypt: async () => [new TextEncoder().encode('thread|read|service'), null] };
    const failure = new Error('IndexedDB read failed');
    const restoreError = new Error('restore unavailable');
    dc.db = { getDBInfo: async () => [null, failure],
      syncDbFromDC: async () => { restores++; return restoreError; } };
    dc.isIOSBrowser = () => false;
    assert.equal((await dc.initUserDB([]))[1], failure);
    assert.equal(restores, 0);
    dc.db.getDBInfo = async () => [null, new Error('db not found')];
    assert.equal((await dc.initUserDB([]))[1], restoreError);
    assert.equal(restores, 1);
  });

  test(`${variant} snapshot retry preserves existing writer history, including on import failure`, async () => {
    class PrivateKey {}
    const writer = new PrivateKey();
    const lid = id('writer');
    const key = { toString: () => 'thread-key', read: () => ({}), defined: () => true, canRead: () => true };
    const existing = { key, logs: [{ id: lid, privKey: writer, head: { id: id('latest'), counter: 30 } }] };
    const localDB = { collections: new Map([['existing', {}]]), async close() {},
      async newCollection(c) { assert.equal(c.name, 'missing'); this.collections.set(c.name, {}); } };
    const factory = { async newDB(_store, _net, _tid, opts) {
      assert.equal(opts.collections.length, 0);
      return localDB;
    } };
    const Manager = methods(fileFor, 'DBManager', ['attachSnapshotThread', 'preloadDBFromReader'], {
      Ed25519PrivKey: PrivateKey, ...(variant === 'cjs' ? { peerId: { peerIdFromPrivateKey: () => lid } } : { peerIdFromPrivateKey: () => lid }),
      [variant === 'source' ? 'ThreadDb' : 'DB']: factory,
      LineReader: class { async readLine() { return 'encoded-log'; } },
      [variant === 'source' ? 'net_pb' : 'net$1']: { pb: { Log: { decode: () => ({ ID: [1] }) } } },
      multibaseDecode: () => new Uint8Array(),
    });
    const manager = new Manager();
    const addr = { id: id('thread') };
    let deletes = 0;
    let imports = 0;
    let preloads = 0;
    manager.network = { addThread: async () => { throw new Error('Failed to add thread: Log exists'); },
      getThread: async () => existing, preLoadLogs: async () => { preloads++; },
      deleteThread: async () => { deletes++; } };
    manager.dbs = new Map();
    manager.deleteDB = manager.deleteThreadNamespace = async () => { deletes++; };
    manager.wrapDB = async () => [{ async has() { return false; } }, { collections: [{ name: 'existing' }, { name: 'missing' }] }, null];
    manager.importDBStateFromReader = async () => { if (++imports === 1) throw new Error('interrupted snapshot'); };
    const preload = () => manager.preloadDBFromReader({}, {}, addr, key, { logKey: writer });
    await assert.rejects(preload(), /interrupted snapshot/);
    assert.equal(manager.dbs.size, 0);
    assert.equal(preloads, 0, 'snapshot heads become visible only after all rows are imported');
    await preload();
    assert.equal(manager.dbs.get('thread'), localDB);
    assert.equal(imports, 2);
    assert.equal(preloads, 1);
    assert.equal(deletes, 0);
    assert.equal(String(existing.logs[0].head.id), 'latest');
    await assert.rejects(manager.attachSnapshotThread(addr, { toString: () => 'other' }, { logKey: writer }), /key mismatch/);
    existing.logs = [];
    await assert.rejects(manager.attachSnapshotThread(addr, key, { logKey: writer }), /Log exists/);
  });

  test(`${variant} snapshot import respects tombstones and detects a concurrent delete at commit`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const { adapter, data } = memoryStore(Adapter);
    const Manager = methods(fileFor, 'DBManager', ['importDBStateFromReader'], {
      multibaseDecode: json,
    });
    const manager = new Manager();
    const documentKey = '/db/collection/ai_chat_list/deleted';
    const revisionKey = '/db/event-revisions/ai_chat_list/deleted';
    let indexed = 0;
    let concurrentDelete = false;
    manager.dbs = new Map([['thread', { datastore: adapter, defaultIndexFunc: () => async () => {
      indexed++;
      if (concurrentDelete) data.set(revisionKey, json('200'));
    } }]]);
    const importRow = async () => {
      const lines = [`${documentKey}|old-row`, null];
      await manager.importDBStateFromReader(id('thread'), { readLine: async () => lines.shift() });
    };
    data.set(revisionKey, json('100'));
    await importRow();
    assert.equal(data.has(documentKey), false);
    assert.equal(indexed, 0);
    data.delete(revisionKey);
    concurrentDelete = true;
    await importRow();
    assert.equal(data.has(documentKey), false);
    assert.ok(data.has(revisionKey));
    concurrentDelete = false;
    data.delete(revisionKey);
    await importRow();
    assert.equal(readJSON(data.get(documentKey)), 'old-row');
  });

  test(`${variant} incomplete or corrupt snapshots fail without publishing history skip markers`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const { adapter } = memoryStore(Adapter);
    const Manager = methods(fileFor, 'DBManager', ['importDBStateFromReader'], {
      multibaseDecode: json,
    });
    const manager = new Manager();
    const markers = [];
    manager.network = { logstore: { metadata: { putBool: async (...args) => markers.push(args) } } };
    manager.dbs = new Map([['thread', { datastore: adapter, defaultIndexFunc: () => async () => {} }]]);
    const logs = [{ lid: 'log', head: { id: 'snapshot-head', counter: 3 } }];
    const lines = [`loginfo|${JSON.stringify(logs)}`];
    await assert.rejects(manager.importDBStateFromReader(id('thread'), { readLine: async () => {
      if (lines.length) return lines.shift();
      throw new Error('download interrupted');
    } }, { decrypt: async () => json(logs) }), /download interrupted/);
    assert.equal(markers.length, 0);
    const corrupt = ['/db/collection/apps/broken|ciphertext', null];
    await assert.rejects(manager.importDBStateFromReader(id('thread'), { readLine: async () => corrupt.shift() },
      { decrypt: async () => { throw new Error('authentication failed'); } }), /authentication failed/);
  });

  test(`${variant} reentering database sync preserves the open database and propagates pull errors`, async () => {
    class ThreadKey {
      constructor(service, read) { this.value = `${service}/${read}`; }
      toString() { return this.value; }
    }
    const Manager = methods(fileFor, 'DBManager', ['syncDBFromDC', 'getDBInfo', 'pullInitial'], {
      SymmetricKey: { fromString: value => value },
      [variant === 'source' ? 'ThreadKey' : 'Key']: ThreadKey,
      ...(variant === 'cjs' ? { peerId: { peerIdFromPrivateKey: () => id('writer') } } : { peerIdFromPrivateKey: () => id('writer') }),
      pullThreadBackgroundTimeout: 1,
      isExpectedThreadDBAbsence: err => err.message === 'db not found',
      Errors: {
        ErrorThreadIDValidation: new Error('invalid thread'), ErrDBNotFound: new Error('db not found'),
      },
    });
    const manager = new Manager();
    const db = { datastore: markerStore() };
    manager.dbs = new Map([['thread', db]]);
    manager.decodeThreadId = async () => id('thread');
    manager.getLogKey = async () => ({});
    let pulls = 0;
    let pullError;
    manager.network = { getThread: async () => ({ key: new ThreadKey('service', 'read') }),
      pullThread: async () => { pulls++; if (pullError) throw pullError; } };
    manager.deleteDB = async () => { throw new Error('database must survive synchronization'); };
    const sync = (read = 'read') => manager.syncDBFromDC({}, 'thread', 'apps', '', read, 'service', true, []);
    assert.equal(await sync(), null);
    assert.equal(manager.dbs.get('thread'), db);
    assert.equal(pulls, 1);
    pullError = new Error('peer unavailable');
    assert.equal(await sync(), pullError);
    assert.match(String(await sync('wrong-key')), /key mismatch/);
    await assert.rejects(manager.pullInitial(id('thread'), db), /peer unavailable/);
    manager.dbs.set('thread', { datastore: db.datastore, getDBInfo: async () => ({ id: 'thread' }) });
    assert.match(String((await manager.getDBInfo(id('thread')))[1]), /db not found/);
    assert.equal(await sync(), pullError);
    assert.match(String((await manager.getDBInfo(id('thread')))[1]), /db not found/);
    pullError = null;
    assert.equal(await sync(), null);
    assert.equal((await manager.getDBInfo(id('thread')))[0].id, 'thread');
  });

  test(`${variant} failed first snapshot keeps its thread and partial rows for retry`, async () => {
    let attached = false;
    const calls = [];
    const localDB = { async close() { calls.push('close'); } };
    const Manager = methods(fileFor, 'DBManager', ['preloadDBFromReader'], {
      [variant === 'source' ? 'ThreadDb' : 'DB']: { newDB: async () => localDB },
      LineReader: class { async readLine() { return 'encoded-log'; } },
      [variant === 'source' ? 'net_pb' : 'net$1']: { pb: { Log: { decode: () => ({ ID: [1] }) } } },
      multibaseDecode: () => new Uint8Array(),
    });
    const manager = new Manager();
    manager.dbs = new Map();
    manager.attachSnapshotThread = async () => { attached = true; return false; };
    const markers = new Map();
    manager.wrapDB = async () => [{
      async has(key) { return markers.has(String(key)); },
      async put(key, value) { markers.set(String(key), value); },
      async delete(key) { markers.delete(String(key)); },
    }, {}, null];
    manager.importDBStateFromReader = async () => {
      assert.equal(manager.dbs.size, 0);
      calls.push('import');
      throw new Error('stream failed');
    };
    manager.network = { preLoadLogs: async () => calls.push('heads') };
    manager.deleteDB = async () => calls.push('delete');
    const key = { defined: () => true, canRead: () => true, read: () => ({}) };
    await assert.rejects(manager.preloadDBFromReader({}, {}, { id: id('thread') }, key), /stream failed/);
    assert.equal(attached, true);
    assert.equal(manager.dbs.size, 0);
    assert.deepEqual(calls, ['import', 'close']);
    assert.ok(markers.has('/snapshot-import-v1'));
    manager.attachSnapshotThread = async () => true;
    manager.importDBStateFromReader = async () => false;
    await manager.preloadDBFromReader({}, {}, { id: id('thread') }, key);
    assert.equal(markers.size, 0);
    assert.equal(manager.dbs.size, 1);
  });

  test(`${variant} snapshot revisions import after documents and preserve newer local rows`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const { adapter, data } = memoryStore(Adapter);
    const Manager = methods(fileFor, 'DBManager', ['importDBStateFromReader'], {
      multibaseDecode: json,
    });
    const manager = new Manager();
    const markers = [];
    manager.network = { logstore: { metadata: { putBool: async (...args) => markers.push(args) } } };
    manager.dbs = new Map([['thread', { datastore: adapter, defaultIndexFunc: () => async () => {} }]]);
    const prefix = '/db/collection/ai_chat_list/';
    const revisions = '/db/event-revisions/ai_chat_list/';
    data.set(prefix + 'local', json('newer-local'));
    const logs = [{ lid: 'log', head: { id: 'complete', counter: 2 } }];
    const lines = [
      `${revisions}imported|old-revision`, `${revisions}local|stale-revision`, '',
      `${prefix}local|stale-row`, `${prefix}imported|imported-row`,
      `loginfo|${JSON.stringify(logs)}`, null,
    ];
    await manager.importDBStateFromReader(id('thread'), { readLine: async () => lines.shift() }, {
      decrypt: async value => {
        const text = readJSON(value);
        return text.startsWith('[') ? new TextEncoder().encode(text) : value;
      },
    });
    assert.equal(readJSON(data.get(prefix + 'local')), 'newer-local');
    assert.equal(data.has(revisions + 'local'), false);
    assert.equal(readJSON(data.get(prefix + 'imported')), 'imported-row');
    assert.equal(readJSON(data.get(revisions + 'imported')), 'old-revision');
    assert.equal(markers.length, 1);
    assert.equal(markers[0][1], '/preloaded_head/complete');
  });

  test(`${variant} reopening a persisted thread without a snapshot keeps schemas and history`, async () => {
    const localDB = { collections: new Map([['existing', {}]]), async newCollection(config) {
      assert.equal(config.name, 'missing');
      this.collections.set(config.name, {});
    } };
    localDB.datastore = markerStore();
    let reused = 0;
    let pulls = 0;
    const Manager = methods(fileFor, 'DBManager', ['newDBFromAddr', 'pullInitial'], {
      [variant === 'source' ? 'ThreadDb' : 'DB']: { newDB: async (_store, _network, _id, opts) => {
        assert.equal(opts.collections.length, 0);
        return localDB;
      } },
      pullThreadBackgroundTimeout: 1,
    });
    const manager = new Manager();
    manager.dbs = new Map();
    manager.context = {};
    manager.attachSnapshotThread = async () => { reused++; return true; };
    manager.wrapDB = async () => [{}, { collections: [{ name: 'existing' }, { name: 'missing' }] }, null];
    manager.network = { pullThread: async () => { pulls++; } };
    const key = { defined: () => true, canRead: () => true };
    assert.equal(await manager.newDBFromAddr({ id: id('thread') }, key, { block: true }), localDB);
    assert.equal(reused, 1);
    assert.equal(pulls, 1);
    assert.equal(localDB.collections.size, 2);
  });

  test(`${variant} snapshot log registration propagates storage failures and tolerates a competing head`, async () => {
    const Network = methods(fileFor, 'Network', ['createExternalLogsIfNotExistForPreload'], { PermanentAddrTTL: 1 });
    const net = new Network();
    let releases = 0;
    let addresses = 0;
    net.getMutexForThread = () => ({ async acquire() {}, release() { releases++; } });
    const failure = new Error('quota exceeded');
    let registrationError = failure;
    net.logstore = { headBook: { heads: async () => [] },
      addLog: async () => { throw registrationError; },
      addrBook: { addAddrs: async () => { addresses++; } } };
    const logs = [{ id: id('log'), addrs: [] }];
    await assert.rejects(net.createExternalLogsIfNotExistForPreload(id('thread'), logs), /quota exceeded/);
    registrationError = Object.assign(new Error('changed'), { code: 'HEAD_CONFLICT' });
    assert.equal(await net.createExternalLogsIfNotExistForPreload(id('thread'), logs), false);
    assert.equal(addresses, 1);
    assert.equal(releases, 2);
  });

  test(`${variant} key-only queries preserve selection without loading record bodies`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['queryKeys']);
    const adapter = new Adapter();
    let reads = 0;
    adapter.store = {
      location: 'apps',
      db: { async getAllKeys(location) {
        assert.equal(location, 'apps');
        return ['/apps/c', '/other/z', '/apps/a', '/apps/b'];
      } },
      get() { reads++; throw new Error('Record bodies must stay unloaded'); },
      query() { reads++; throw new Error('Record bodies must stay unloaded'); },
    };
    const collect = async (query, options) => {
      const keys = [];
      for await (const key of adapter.queryKeys(query, options)) keys.push(key.toString());
      return keys;
    };
    assert.deepEqual(await collect({ prefix: '/apps/', orders: [(a, b) => a.toString().localeCompare(b.toString())], offset: 1, limit: 1 }), ['/apps/b']);
    assert.deepEqual(await collect({ prefix: '/apps/', filters: [(key) => key.toString() !== '/apps/a'] }), ['/apps/c', '/apps/b']);
    assert.deepEqual(await collect({ limit: 0 }), []);
    assert.equal(reads, 0);
    const abort = new AbortController();
    abort.abort(new Error('query cancelled'));
    await assert.rejects(collect({}, { signal: abort.signal }), /query cancelled/);
  });

  test(`${variant} database preload reads keys and loads each database once`, async () => {
    let loads = 0;
    const database = { async newDB() { loads++; return {}; } };
    const Manager = methods(fileFor, 'DBManager', ['loadDbs'], {
      dsManagerBaseKey: new Key('/manager'),
      ThreadID: variant === 'cjs' ? { ThreadID: { fromString: id } } : { fromString: id },
      ThreadDb: database, DB: database,
    });
    const manager = new Manager();
    manager.dbs = new Map();
    manager.opts = {};
    manager.store = {
      async *queryKeys(query) {
        assert.equal(query.prefix, '/manager');
        yield new Key('/manager/thread-a/db/name');
        yield new Key('/manager/thread-a/db/schemas/apps');
        yield new Key('/manager/thread-b/db/name');
        yield new Key('/manager/incomplete/db/name');
      },
      query() { throw new Error('Database preload must only query keys'); },
    };
    manager.wrapDB = async (_, tid) => [{
      async has(key) { return String(tid) === 'incomplete' && String(key) === '/snapshot-import-v1'; },
    }, {}, null];
    await manager.loadDbs();
    assert.equal(loads, 2);
    assert.equal(manager.dbs.size, 2);
  });
  test(`${variant} concurrent refresh shares a pull only for the same manager, thread and peer mode`, async () => {
    const Module = methods(fileFor, 'DatabaseModule', ['refreshDBFromDC'], {
      [variant === 'source' ? 'logger' : 'logger$9']: quietConsole,
    });
    const database = new Module();
    database.assertInitialized = () => {};
    database.initDBManager = async () => {};
    const gate = deferred();
    let pulls = 0;
    const refreshDBFromDC = async () => { pulls++; return gate.promise; };
    database.context = { dbManager: { refreshDBFromDC } };
    const callers = Array.from({ length: 100 }, () => database.refreshDBFromDC('a'));
    await tick();
    assert.equal(pulls, 1);
    callers.push(database.refreshDBFromDC('b'), database.refreshDBFromDC('a', false));
    await tick();
    assert.equal(pulls, 3);
    database.context.dbManager = { refreshDBFromDC };
    callers.push(database.refreshDBFromDC('a'));
    await tick();
    assert.equal(pulls, 4);
    const failure = new Error('offline');
    gate.resolve(failure);
    assert.ok((await Promise.all(callers)).every(err => err === failure));
    assert.equal(database.activeRefreshes.size, 0);
    await database.refreshDBFromDC('a');
    assert.equal(pulls, 5);
  });

  test(`${variant} matching schemas avoid writes but missing indexes and changed schemas are repaired`, async () => {
    const DB = methods(fileFor, 'DB', ['upgradeCollections']);
    const db = new DB();
    const schema = { type: 'object' };
    const indexes = new Map([['_id', { unique: true }], ['_mod', { unique: false }]]);
    db.collections = new Map([['apps', { schema, indexes }]]);
    const writes = [];
    db.newCollection = async (config, force) => { assert.equal(force, true); writes.push(config.name); };
    const config = { name: 'apps', schema: { ...schema } };
    await db.upgradeCollections([config]);
    assert.deepEqual(writes, []);
    await db.upgradeCollections([{ ...config, schema: { ...schema, title: 'changed' } }]);
    await db.upgradeCollections([{ ...config, indexes: [{ path: 'title', unique: false }] }]);
    indexes.delete('_mod');
    await db.upgradeCollections([config, { ...config, name: 'missing' }]);
    assert.deepEqual(writes, ['apps', 'apps', 'apps', 'missing']);
  });

  test(`${variant} missing local blocks never turn an existing database into a verified empty start`, async () => {
    const Network = methods(fileFor, 'Network', ['threadOffsets'], {
      getHeadUndef: async () => ({ counter: 0 }),
    });
    const net = new Network();
    const log = { id: id('log'), head: { id: id('unavailable'), counter: 50000 } };
    net.logstore = { getThread: async () => ({ logs: [log] }) };
    net.uniquePeers = async () => [];
    net.isKnown = async () => false;
    const status = { empty: false };
    const [offsets] = await net.threadOffsets(id('thread'), status);
    assert.equal(offsets.log.counter, 0);
    assert.equal(status.empty, false);
    log.head = { counter: 0 };
    await net.threadOffsets(id('thread'), status);
    assert.equal(status.empty, true);
  });

  test(`${variant} normal pulls never replay legacy history, even after a manual repair times out`, async () => {
    let timeout, signal, reads = 0, locked = false;
    const Network = methods(fileFor, 'Network', ['pullThreadDeal', 'repairHistory',
      'pendingHistoryRepair', 'repairThreadRecords'], {
      netPullingLimit: 500, IOS_RECORD_PULL_LIMIT: 100,
      setTimeout(fn, delay) { assert.equal(delay, 15000); timeout = fn; },
    });
    const net = new Network();
    net.historyRepairs = new Map();
    net.recentFullRecordPulls = new Map();
    const tid = id('thread'), gate = deferred(), connector = {};
    net.getConnector = () => [connector, true];
    net.getRecordSyncMutex = () => ({
      async acquire() { assert.equal(locked, false); locked = true; },
      release() { locked = false; },
    });
    net.threadOffsets = async () => [{}, [id('peer')]];
    net.getPeers = async () => [];
    net.logstore = { metadata: {
      getBool: async (_, key) => key === 'record-chain-order-repair-v2', getString: async () => null,
    } };
    net.getRecords = async () => ({});
    net.syncThreadHeadsFromPeer = async () => {};
    net.getRecord = async (_, cid, abort) => {
      assert.equal(locked, false);
      reads++;
      signal = abort;
      return gate.promise;
    };
    await net.pullThreadDeal(tid);
    await tick();
    assert.equal(net.pendingHistoryRepair('thread'), undefined);
    assert.equal(reads, 0);
    net.logstore.getThread = async () => ({ logs: [{ id: id('log'), head: { id: id('known'), counter: 1000000 } }] });
    const task = net.repairHistory(tid);
    assert.equal(net.repairHistory(tid), task);
    await tick();
    await net.pullThreadDeal(tid);
    assert.equal(net.pendingHistoryRepair('thread'), task);
    assert.equal(reads, 1);
    timeout();
    await assert.rejects(task, /timed out/);
    await net.pullThreadDeal(tid);
    await tick();
    assert.equal(reads, 1);
    assert.equal(signal.aborted, true);
    assert.equal(net.pendingHistoryRepair('thread'), undefined);
  });

  test(`${variant} history resumes at the first uncommitted CID and stops on session close`, async () => {
    const Network = methods(fileFor, 'Network', ['repairThreadRecords'], {
      CID: { parse: id }, CID$1: { parse: id },
    });
    const net = new Network();
    let cursor, complete = false, fail = true, writes = 0;
    const reads = [];
    const connector = {
      getNetRecordCreateTime: async () => 1n,
      handleNetRecords: async () => { writes++; },
    };
    net.getConnector = () => [connector, true];
    net.logstore = { metadata: {
      getBool: async () => complete, putBool: async () => { complete = true; },
      getString: async () => cursor, putString: async (_, key, next) => { cursor = next; },
    } };
    net.logstore.getThread = async () => ({ logs: [{ id: id('log'), head: { id: id('33') } }] });
    const restore = () => net.repairThreadRecords(id('thread'));
    net.getRecord = async (_, cid) => {
      const n = Number(cid.toString());
      reads.push(n);
      if (n === 1 && fail) connector.closed = true;
      return { cid: () => cid, prevID: () => n === 1 ? undefined : id(String(n - 1)) };
    };
    await assert.rejects(restore(), /connection changed/);
    assert.equal(cursor, '1');
    assert.equal(complete, false);
    assert.equal(writes, 1);
    connector.closed = fail = false;
    await restore();
    assert.equal(complete, true);
    assert.equal(writes, 2);
    assert.deepEqual(reads.slice(31), [2, 1, 1]);
  });

  test(`${variant} history repair decodes once per record with bounded reads and ordered pages`, async () => {
    const Network = methods(fileFor, 'Network', ['repairThreadRecords']);
    const net = new Network();
    let reads = 0, active = 0, peak = 0, done = false;
    const count = 1000;
    const decode = async (_store, record) => ({
      async getBody() {
        reads++;
        peak = Math.max(peak, ++active);
        await tick();
        active--;
        return { data: () => record.n, rawData: () => record.n };
      },
    });
    const DB = methods(fileFor, 'DB', ['getNetRecordCreateTime', 'handleNetRecords'], {
      threadEvent: { EventFromRecord: decode }, EventFromRecord: decode,
    });
    const db = new DB();
    const key = { read() {} };
    db.connector = { net: { bstore: {} } };
    db.eventcodec = { eventsFromBytes: async timestamp => [{ timestamp }] };
    let dispatches = 0;
    db.dispatch = async events => {
      assert.ok(events.length <= 32);
      assert.ok(events.every((event, i) => event.timestamp === count - dispatches * 32 - events.length + i + 1));
      dispatches++;
    };
    const connector = {
      getNetRecordCreateTime: record => db.getNetRecordCreateTime(record, key),
      handleNetRecords: records => db.handleNetRecords(records, key),
    };
    net.getConnector = () => [connector, true];
    net.logstore = {
      getThread: async () => ({ logs: [{ id: id('log'), head: { id: id(String(count)) } }] }),
      metadata: { getString: async () => null, putString: async () => {}, getBool: async () => done, putBool: async () => { done = true; } },
    };
    net.getRecord = async (_, cid) => {
      const n = Number(cid.toString());
      return { n, cid: () => cid, prevID: () => n === 1 ? undefined : id(String(n - 1)) };
    };
    await net.repairThreadRecords(id('a'));
    await net.repairThreadRecords(id('a'));
    assert.equal(reads, count);
    assert.equal(peak, 4);
    assert.equal(dispatches, Math.ceil(count / 32));
  });

  test(`${variant} public sync propagates returned and thrown exchange errors`, async () => {
    const DatabaseModule = methods(fileFor, 'DatabaseModule', ['syncDBToDC'], {
      [variant === 'source' ? 'logger' : 'logger$9']: { ...quietConsole, info() {} },
    });
    const database = new DatabaseModule();
    database.assertInitialized = () => {};
    database.initDBManager = async () => {};
    const failure = new Error('offline');
    const manager = { syncDBToDC: async () => failure };
    database.context = { dbManager: manager };
    assert.equal(await database.syncDBToDC('thread'), failure);
    manager.syncDBToDC = async () => { throw failure; };
    assert.equal(await database.syncDBToDC('thread'), failure);
    manager.syncDBToDC = async () => null;
    assert.equal(await database.syncDBToDC('thread'), null);
  });

  test(`${variant} public refresh preserves returned and thrown synchronization errors`, async () => {
    const DatabaseModule = methods(fileFor, 'DatabaseModule', ['refreshDBFromDC'], {
      [variant === 'source' ? 'logger' : 'logger$9']: quietConsole,
    });
    const database = new DatabaseModule();
    database.assertInitialized = () => {};
    database.initDBManager = async () => {};
    const failure = new Error('history block unavailable');
    const calls = [];
    database.context = { dbManager: {
      async refreshDBFromDC(...args) { calls.push(args); return failure; },
    } };
    assert.equal(await database.refreshDBFromDC('thread', false), failure);
    assert.deepEqual(calls, [['thread', false]]);
    database.context.dbManager.refreshDBFromDC = async () => { throw failure; };
    assert.equal(await database.refreshDBFromDC('thread'), failure);
    database.context.dbManager.refreshDBFromDC = async () => null;
    assert.equal(await database.refreshDBFromDC('thread'), null);
  });

  test(`${variant} transactions stage changes, read their own writes, and roll back failed commits`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const store = memoryStore(Adapter);
    const key = new Key('/app');
    let txn = await store.adapter.newTransactionExtended(false);
    await txn.put(key, json({ title: 'new' }));
    assert.equal(store.data.size, 0);
    assert.equal(readJSON(await txn.get(key)).title, 'new');
    const entries = [];
    for await (const entry of txn.queryExtended({ prefix: '/app' })) entries.push(entry);
    assert.equal(entries.length, 1);
    txn.discard();
    assert.equal(store.data.size, 0);
    txn = await store.adapter.newTransactionExtended(false);
    await txn.put(key, json({ title: 'saved' }));
    await txn.commit();
    store.failCommits(true);
    txn = await store.adapter.newTransactionExtended(false);
    await txn.delete(key);
    await assert.rejects(txn.commit(), /quota exceeded/);
    assert.equal(readJSON(store.data.get('/app')).title, 'saved');
    store.failCommits(false);
    store.failOperationAt('/broken');
    txn = await store.adapter.newTransactionExtended(false);
    await txn.delete(key);
    await txn.put(new Key('/broken'), json({}));
    await assert.rejects(txn.commit(), /uncloneable value/);
    assert.equal(readJSON(store.data.get('/app')).title, 'saved');
  });

  test(`${variant} replay restores missing apps, protects newer data/deletes, and rolls back index failures`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const Patcher = methods(fileFor, 'JsonPatcher', ['reduce', 'processEvent', 'parseEvent', 'sortEvents', 'wrapError']);
    const { adapter, data } = memoryStore(Adapter);
    const patcher = new Patcher();
    const base = new Key('/db/collection');
    const key = '/db/collection/ai_chat_list/app';
    data.set(key, json({ title: 'today', _mod: '3000000999' }));
    const reduce = (events, index = async () => {}) => patcher.reduce(events, adapter, base, index);
    await reduce([event(1000000000n, 1, { title: 'old' })]);
    assert.equal(readJSON(data.get(key)).title, 'today');
    await reduce([event(2000000000n, 0, { title: 'missing' }, 'missing')]);
    assert.equal(readJSON(data.get('/db/collection/ai_chat_list/missing')).title, 'missing');
    await reduce([event(4000000000n, 2)]);
    await reduce([event(3500000000n, 1, { title: 'stale' })]);
    assert.equal(data.has(key), false);
    const before = new Map(data);
    await assert.rejects(reduce([
      event(5000000000n, 0, { title: 'first' }, 'first'),
      event(6000000000n, 0, { title: 'second' }, 'second'),
    ], async (_collection, recordKey) => {
      if (recordKey.toString().endsWith('/second')) throw new Error('index failed');
    }), /index failed/);
    assert.deepEqual(data, before);
    // Older snapshots can contain a nonnumeric _mod value.
    data.set(key, json({ title: 'legacy', _mod: 'legacy-value' }));
    data.delete('/db/event-revisions/ai_chat_list/app');
    await reduce([event(7000000000n, 1, { title: 'updated' })]);
    assert.equal(readJSON(data.get(key)).title, 'updated');
  });

  test(`${variant} local event timestamps stay monotonic in the same millisecond`, () => {
    const Patcher = methods(fileFor, 'JsonPatcher', ['convertActions'], {
      Date: { now: () => 1000 }, Math: Object.assign(Object.create(Math), { random: () => 0 }),
    });
    const patcher = new Patcher();
    const action = { type: 0, collectionName: 'apps', instanceID: 'app', current: json({}) };
    const first = patcher.convertActions([action])[0];
    const second = patcher.convertActions([action])[0];
    assert.ok(second.timestamp > first.timestamp);
  });

  test(`${variant} legacy same-timestamp actions apply in order and remain retryable`, async () => {
    const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
    const Patcher = methods(fileFor, 'JsonPatcher', ['reduce', 'processEvent', 'parseEvent', 'sortEvents', 'wrapError']);
    const { adapter, data } = memoryStore(Adapter);
    const patcher = new Patcher();
    const base = new Key('/db/collection');
    const key = '/db/collection/ai_chat_list/app';
    const batch = [event(100n, 0, { title: 'first' }), event(100n, 1, { title: 'last' })];
    await patcher.reduce(batch, adapter, base, async () => {});
    assert.equal(readJSON(data.get(key)).title, 'last');
    await patcher.reduce(batch, adapter, base, async () => {});
    assert.equal(readJSON(data.get(key)).title, 'last');
    await patcher.reduce([event(200n, 1, { title: 'deleted' }), event(200n, 2)], adapter, base, async () => {});
    assert.equal(data.has(key), false);
    await patcher.reduce([event(100n, 1, { title: 'stale' })], adapter, base, async () => {});
    assert.equal(data.has(key), false);
  });

  test(`${variant} remote records use the blockstore and decode the full batch before dispatch`, async () => {
    const bstore = { async get() { return json({ title: 'recovered' }); } };
    const decodeEvent = async (_store, record) => ({
      async getBody(blockstore) {
        if (record.broken) throw new Error('missing body');
        const bytes = await blockstore.get('body');
        return { rawData: () => bytes };
      },
    });
    const DB = methods(fileFor, 'DB', ['handleNetRecord', 'handleNetRecords'], {
      threadEvent: { EventFromRecord: decodeEvent }, EventFromRecord: decodeEvent,
    });
    const db = new DB();
    db.connector = { net: { bstore } };
    db.eventcodec = { async eventsFromBytes(bytes) { return [readJSON(bytes)]; } };
    const dispatched = [];
    db.dispatch = async (events) => { dispatched.push(...events); };
    const key = { read() {} };
    assert.equal(await db.handleNetRecord(toThreadRecord({}, 'thread', 'log'), key), undefined);
    assert.equal(dispatched[0].title, 'recovered');
    dispatched.length = 0;
    const error = await db.handleNetRecords([
      toThreadRecord({}, 'thread', 'log'), toThreadRecord({ broken: true }, 'thread', 'log'),
    ], key);
    assert.match(error.message, /missing body/);
    assert.equal(dispatched.length, 0);
  });

  test(`${variant} failed application or validation keeps the log head retryable`, async () => {
    class ThreadEvent { async getBody() { return {}; } }
    const Network = methods(fileFor, 'Network', ['withThreadWriteLock', 'putRecords'], {
      Event: ThreadEvent, Event$1: ThreadEvent,
      SymmetricKey: { fromSymKey: (key) => key }, KeyConverter: { async publicFromBytes() {} },
    });
    const net = new Network();
    let head = { id: id('previous'), counter: 6 };
    const calls = [];
    const record = { cid: () => id('next'), data: () => json({}), pubKey: () => new Uint8Array(),
      async getBlock() { return new ThreadEvent(); } };
    const connector = { async handleNetRecord() { calls.push('apply'); return new Error('write failed'); },
      async validateNetRecordBody() {} };
    net.knownLogs = new Set(['thread:log']);
    net.loadRecords = async () => [[toThreadRecord(record, 'thread', 'log')], head];
    net.getMutexForThread = mutex;
    net.currentHead = async () => head;
    net.getConnector = () => [connector, true];
    net.bstore = { async put() { calls.push('block'); } };
    net.logstore = { keyBook: { async readKey() { return {}; } },
      headBook: { async setHead(_tid, _lid, value, expected) {
        assert.equal(expected.counter, head.counter);
        assert.equal(String(expected.id), String(head.id));
        calls.push('head');
        head = value;
      } } };
    await assert.rejects(net.putRecords(id('thread'), id('log'), [record], 7), /write failed/);
    assert.equal(head.counter, 6);
    connector.handleNetRecord = async () => { calls.push('apply'); };
    const preparedHead = head;
    head = { ...head, counter: 16 };
    net.loadRecords = async () => [[toThreadRecord(record, 'thread', 'log')], preparedHead];
    calls.length = 0;
    await net.putRecords(id('thread'), id('log'), [record], 7);
    assert.deepEqual(calls, ['apply', 'block', 'head']);
    assert.equal(head.counter, 17);
    net.loadRecords = async () => [[toThreadRecord(record, 'thread', 'log')], head];
    connector.validateNetRecordBody = async () => new Error('invalid collection');
    calls.length = 0;
    await assert.rejects(net.putRecords(id('thread'), id('log'), [record], 8), /invalid collection/);
    assert.equal(calls.length, 0);
    assert.equal(head.counter, 17);
  });

  test(`${variant} one-time history repair retries failures and replays acknowledged records atomically`, async () => {
    const Network = methods(fileFor, 'Network', ['repairThreadRecords']);
    const net = new Network();
    const metadata = new Map();
    const records = new Map([
      ['new', { cid: () => id('new'), prevID: () => id('old'), time: 2n }],
      ['old', { cid: () => id('old'), prevID: () => id('snapshot'), time: 1n }],
      ['snapshot', { cid: () => id('snapshot'), prevID: () => undefined, time: 0n }],
    ]);
    metadata.set('/preloaded_head/snapshot', true);
    let fail = true;
    let replayed = [];
    const connector = {
      async getNetRecordCreateTime(rec) { return rec.value().time; },
      async handleNetRecords(batch) {
        if (fail) return new Error('retry repair');
        replayed = batch.map((rec) => rec.value().cid().toString());
      },
    };
    net.getConnector = () => [connector, true];
    net.getRecord = async (_tid, cid) => records.get(cid.toString());
    net.logstore = {
      async getThread() { return { logs: [{ id: id('log'), head: { id: id('new'), counter: 12 } }] }; },
      metadata: {
        async getString(_tid, key) { return metadata.get(key); },
        async putString(_tid, key, value) { metadata.set(key, value); },
        async getBool(_tid, key) { return metadata.get(key); },
        async putBool(_tid, key, value) { metadata.set(key, value); },
      },
    };
    await assert.rejects(net.repairThreadRecords(id('thread')), /retry repair/);
    assert.equal(metadata.has('record-application-repair-v1'), false);
    fail = false;
    await net.repairThreadRecords(id('thread'));
    assert.deepEqual([...replayed], ['snapshot', 'old', 'new']);
    assert.equal(metadata.get('record-application-repair-v1'), true);
    net.getRecord = async () => { throw new Error('must not replay twice'); };
    await net.repairThreadRecords(id('thread'));
  });

  test(`${variant} record preparation failure prevents later records from advancing heads`, async () => {
    const Network = methods(fileFor, 'Network', ['_processPulledRecords'], {
      peerIdFromString: id, peerIdFromString$1: id, peerId: { peerIdFromString: id },
    });
    const net = new Network();
    net.getConnector = () => [{}, true];
    let applied = 0;
    net.putRecords = async () => { applied++; };
    await assert.rejects(net._processPulledRecords(id('thread'), {
      log: { counter: 7, records: [{ async getBlock() { throw new Error('missing block'); } }] },
    }), /missing block/);
    assert.equal(applied, 0);
  });

  test(`${variant} cached records without counters are retried until the head acknowledges them`, async () => {
    class ThreadEvent {
      async getHeader() { return {}; }
      async getBody() { return {}; }
    }
    const Network = methods(fileFor, 'Network', ['loadRecords'], {
      Event: ThreadEvent, Event$1: ThreadEvent,
    });
    const net = new Network();
    const previous = id('previous');
    net.logVerificationKey = async () => 'key';
    const record = { cid: () => id('next'), prevID: () => previous,
      async verify(key) { assert.equal(key, 'key'); },
      async getBlock() { return new ThreadEvent(); } };
    net.currentHead = async () => ({ id: previous, counter: 6 });
    net.isKnown = async () => true;
    net.addMany = async () => {};
    const [pending] = await net.loadRecords(id('thread'), id('log'), [record], undefined);
    assert.equal(pending.length, 1);
    net.currentHead = async () => ({ id: id('next'), counter: 7 });
    const [acknowledged] = await net.loadRecords(id('thread'), id('log'), [record], undefined);
    assert.equal(acknowledged.length, 0);
  });

  test(`${variant} pulled records and fetched parents must verify against the log key before storage`, async () => {
    class ThreadEvent {
      async getHeader() { return {}; }
      async getBody() { return {}; }
    }
    const peerIdFromPublicKey = key => id(key.name);
    const Network = methods(fileFor, 'Network', ['loadRecords', 'logVerificationKey'], {
      Event: ThreadEvent, Event$1: ThreadEvent, peerIdFromPublicKey, peerId: { peerIdFromPublicKey },
    });
    const net = new Network();
    const log = id('log');
    const key = { name: 'log' };
    net.logstore = { keyBook: { async pubKey() { return key; } } };
    net.currentHead = async () => ({ id: id('base'), counter: 5 });
    let invalid = 'parent';
    const checked = [];
    const record = (name, prev) => ({
      cid: () => id(name), prevID: () => id(prev), async getBlock() { return new ThreadEvent(); },
      async verify(actual) {
        assert.equal(actual, key);
        checked.push(name);
        if (invalid === name) return new Error('invalid signature ' + name);
      },
    });
    net.getRecord = async () => record('parent', 'base');
    let stored = 0;
    net.addMany = async () => { stored++; };
    const load = () => net.loadRecords(id('thread'), log, [record('child', 'parent')], 7);
    await assert.rejects(load(), /invalid signature parent/);
    assert.equal(stored, 0);
    invalid = 'child';
    await assert.rejects(load(), /invalid signature child/);
    assert.equal(stored, 1);
    assert.deepEqual(checked, ['parent', 'parent', 'child']);
    key.name = 'another-log';
    await assert.rejects(load(), /mismatched database log public key/);
    assert.equal(stored, 1);
  });

  test(`${variant} duplicate CIDs cannot advance counters and unrelated chains are rejected`, async () => {
    class ThreadEvent {
      async getHeader() { return {}; }
      async getBody() { return {}; }
    }
    const Network = methods(fileFor, 'Network', ['loadRecords'], { Event: ThreadEvent, Event$1: ThreadEvent });
    const net = new Network();
    const record = (name, prev) => ({ cid: () => id(name), prevID: () => prev ? id(prev) : undefined,
      async getBlock() { return new ThreadEvent(); } });
    net.currentHead = async () => ({ id: id('head'), counter: 10 });
    net.addMany = async () => {};
    const [duplicate] = await net.loadRecords(id('thread'), id('log'), [record('head', 'old')], 100);
    assert.equal(duplicate.length, 0, 'a higher advertised counter does not reapply a CID');
    await assert.rejects(net.loadRecords(id('thread'), id('log'), [record('sibling', 'old')], 10), /CID differs/);
    const history = { old: record('old'), branch: record('branch', 'old') };
    net.getRecord = async (_tid, cid) => history[cid.toString()];
    await assert.rejects(net.loadRecords(id('thread'), id('log'), [history.branch], 100), /does not extend/);
    history.old = record('old', 'branch');
    await assert.rejects(net.loadRecords(id('thread'), id('log'), [history.branch], 100), /Cycle/);
  });

  test(`${variant} application timestamps cannot reorder a log's physical record chain`, async () => {
    class ThreadEvent {
      async getHeader() { return {}; }
      async getBody() { return {}; }
    }
    const Network = methods(fileFor, 'Network', ['_processPulledRecords'], {
      Event: ThreadEvent, Event$1: ThreadEvent,
      peerIdFromString: id, peerIdFromString$1: id, peerId: { peerIdFromString: id },
    });
    const net = new Network();
    net.addMany = async () => {};
    const records = [3n, 1n, 2n].map((time, index) => ({ time, cid: () => id('record-' + index),
      async getBlock() { return new ThreadEvent(); } }));
    net.getConnector = () => [{ async getNetRecordCreateTime(rec) { return rec.value().time; } }, true];
    let applied;
    net.putRecords = async (_tid, _lid, batch, counter) => { applied = { batch, counter }; };
    await net._processPulledRecords(id('thread'), { log: { records, counter: 13 } });
    assert.deepEqual(applied.batch.map(record => record.cid().toString()), ['record-0', 'record-1', 'record-2']);
    assert.equal(applied.counter, 13);
  });

  test(`${variant} authoritative heads recover a stale counter only after every CID is applied`, async () => {
    const Network = methods(fileFor, 'Network', ['syncThreadHeadsFromPeer'], { IOS_RECORD_PULL_LIMIT: 100 });
    const net = new Network();
    let head = { id: id('old'), counter: 100 };
    const remote = { id: id('new'), counter: 3 };
    const client = { async getLogs() { return [{ id: id('log'), head: remote }]; } };
    net.currentHead = async () => head;
    net.readRemoteBranch = async () => [toThreadRecord({ cid: () => remote.id, prevID: () => localId }, 'thread', 'log')];
    const localId = head.id;
    net.putRecords = async () => { throw new Error('application failed'); };
    net.getMutexForThread = mutex;
    net.logstore = { metadata: { async getBool() { return false; }, async getString() { return null; } },
      headBook: { async setHead(_tid, _lid, value) { head = value; } } };
    await assert.rejects(net.syncThreadHeadsFromPeer(id('thread'), null, client), /application failed/);
    assert.equal(head.id.toString(), 'old');
    assert.equal(head.counter, 100);
    net.putRecords = async (_tid, _lid, batch, counter) => {
      assert.equal(counter, undefined, 'a corrupt local counter cannot skip physical successors');
      head = { id: batch[0].cid(), counter: 101 };
    };
    await net.syncThreadHeadsFromPeer(id('thread'), null, client);
    assert.equal(head.id.toString(), 'new');
    assert.equal(head.counter, 3);
  });

  test(`${variant} diverged history is validated and merged without replacing local edits`, async () => {
    class ThreadEvent { async getBody() { return {}; } }
    const Network = methods(fileFor, 'Network', ['syncThreadHeadsFromPeer'], {
      Event: ThreadEvent, Event$1: ThreadEvent, IOS_RECORD_PULL_LIMIT: 100, KeyConverter: { async publicFromBytes() { return {}; } },
    });
    const net = new Network();
    const metadata = new Map();
    net.logstore = { metadata: { async getString(_tid, key) { return metadata.get(key); }, async putString(_tid,key,value) { metadata.set(key,value); }, async getBool(_tid, key) { return metadata.get(key); },
      async putBool(_tid, key, value) { metadata.set(key, value); } } };
    const local = { id: id('local'), counter: 10 };
    net.currentHead = async () => local;
    const client = { async getLogs() { return [{ id: id('log'), head: { id: id('remote'), counter: 20 } }]; } };
    net.getRecord = async () => ({});
    net.putRecords = async () => { throw new Error('Database record chain does not extend the acknowledged head'); };
    net.logVerificationKey = async () => 'key';
    let badSignature = true;
    net.readRemoteBranch = async () => [{ value: () => ({
      prevID: () => undefined, async getBlock() { return new ThreadEvent(); }, pubKey() {},
      async verify(key) {
        assert.equal(key, 'key');
        if (badSignature) return new Error('bad branch signature');
      },
    }) }];
    let fail = true;
    let applied = 0;
    net.getConnector = () => [{ threadKey: { read: () => ({}) }, async validateNetRecordBody() {},
      async handleNetRecords() { if (fail) return new Error('write failed'); applied++; } }, true];
    await assert.rejects(net.syncThreadHeadsFromPeer(id('thread'), null, client), /bad branch signature/);
    assert.equal(metadata.size, 0);
    badSignature = false;
    await assert.rejects(net.syncThreadHeadsFromPeer(id('thread'), null, client), /write failed/);
    assert.equal(metadata.size, 0);
    fail = false;
    await net.syncThreadHeadsFromPeer(id('thread'), null, client);
    await net.syncThreadHeadsFromPeer(id('thread'), null, client);
    assert.equal(applied, 1);
    assert.equal(local.id.toString(), 'local');
  });

  test(`${variant} recovery follows the advertised CID when sequence indexes return a different page`, async () => {
    const Network = methods(fileFor, 'Network', ['readRemoteBranch'], { IOS_RECORD_PULL_LIMIT: 2 });
    const net = new Network();
    const rec = (name, prev) => ({ cid: () => id(name), prevID: () => prev ? id(prev) : undefined });
    const records = [rec('a'), rec('b', 'a'), rec('c', 'b')];
    const log = { id: id('log'), head: { id: id('c'), counter: 10 } };
    let pages = 0;
    net.buildGetRecordsRequest = async () => ({ req: {}, serviceKey: {} });
    const source = { async getRecordsFromPeer() {
      pages++;
      return { log: { records: pages === 1 ? records.slice(1) : [rec('wrong')] } };
    } };
    net.getRecord = async (_tid, cid) => { assert.equal(cid.toString(), 'a'); return records[0]; };
    const branch = await net.readRemoteBranch(id('thread'), log, source, [log]);
    assert.deepEqual(Array.from(branch, entry => entry.value().cid().toString()), ['a', 'b', 'c']);
    assert.equal(pages, 2);
    pages = 0;
    const suffix = await net.readRemoteBranch(id('thread'), log, source, [log], new Set(['b']));
    assert.deepEqual(Array.from(suffix, entry => entry.value().cid().toString()), ['c']);
    assert.equal(pages, 1, 'later sync stops at the previously applied branch head');
    pages = 0;
    net.buildGetRecordsRequest = async (_, offsets, limit) => {
      assert.equal(offsets.log.counter, 9);
      assert.equal(offsets.log.id.toString(), "b");
      assert.equal(limit, 1);
      return { req: {}, serviceKey: {} };
    };
    await net.readRemoteBranch(id('thread'), log, source, [log], new Set(['b']), 9, id('b'));
    assert.equal(pages, 1);
  });

  test(`${variant} reverse paging attaches only the correct CID and survives a divergent parent`, async () => {
    const Network = methods(fileFor, 'Network', ['readRemoteBranch'], { IOS_RECORD_PULL_LIMIT: 2 });
    const net = new Network();
    const calls = [];
    net.buildGetRecordsRequest = async (_, offsets, limit) => {
      const { counter, id } = offsets.log;
      calls.push([counter, id?.toString(), limit]);
      return { req: { counter, id, limit }, serviceKey: {} };
    };
    const peer = { async getRecordsFromPeer({ counter, id: parent, limit }) {
      if (parent) throw new Error('record offset is outside the committed log history');
      return { log: { records: Array.from({ length: limit }, (_, i) => {
        const n = counter + i + 1;
        return { cid: () => id(String(n)), prevID: () => n > 1 ? id(String(n-1)) : undefined };
      }) } };
    } };
    const log = { id: id('log'), head: { id: id('5'), counter: 5 } };
    const records = await net.readRemoteBranch(id('thread'), log, peer, [log], new Set(['other']), 2, id('other'));
    assert.deepEqual(calls, [[3, undefined, 2], [2, 'other', 1], [2, undefined, 1], [0, undefined, 2]]);
    assert.deepEqual(Array.from(records, r => String(r.value().cid())), ['1','2','3','4','5']);
  });

  test(`${variant} multi-peer synchronization waits for every selected peer and reports unavailable peers`, async () => {
    const Network = methods(fileFor, 'Network', ['pullThread', 'pullThreadDeal'], {
      Math: Object.assign(Object.create(Math), { random: () => 0.99 }),
      netPullingLimit: 500, IOS_RECORD_PULL_LIMIT: 100,
    });
    const net = new Network();
    const peers = [id('first'), id('second')];
    const secondPeer = deferred();
    net.getRecordSyncMutex = mutex;
    net.syncThreadHeadsFromPeer = async () => {};
    net.logstore = { metadata: { async getBool(_tid, key) { return key === 'record-chain-order-repair-v2'; } } };
    net.threadOffsets = async () => [{}, [...peers]];
    net.getPeers = async () => [...peers];
    net.recentFullRecordPulls = new Map();
    net.getRecords = async ([peer]) => peer.toString() === 'second' ? secondPeer.promise : {};
    let completed = false;
    const pending = net.pullThreadDeal(id('thread'), true).then(() => { completed = true; });
    await tick();
    assert.equal(completed, false);
    secondPeer.resolve({});
    await pending;
    assert.equal(completed, true);
    const missing = Object.assign(new Error('collection not found: missing_table'), {
      code: 'ERR_COLLECTION_NOT_FOUND',
    });
    const timeout = new Error('timeout');
    net.getRecords = async ([peer]) => { throw peer === peers[0] ? missing : timeout; };
    net.syncThreadHeadsFromPeer = async () => { throw timeout; };
    const Manager = methods(fileFor, 'DBManager', ['refreshDBFromDC']);
    const manager = new Manager();
    manager.network = net;
    manager.decodeThreadId = async () => id('thread');
    let releases = 0;
    manager.dc = { acquireBackgroundTransport: async () => () => { releases++; } };
    const error = await manager.refreshDBFromDC('thread', true);
    assert.match(error.message, /thread.*every peer.*missing_table/);
    assert.equal(error.cause.cause, missing);
    assert.equal(error.cause.failures.length, 2);
    assert.equal(error.cause.failures[0].recovery, timeout);
    assert.equal(releases, 1);
    // A later successful peer supersedes previous failures.
    net.getRecords = async ([peer]) => { if (peer === peers[0]) throw missing; return {}; };
    net.syncThreadHeadsFromPeer = async () => {};
    assert.equal(await manager.refreshDBFromDC('thread', true), null);
    assert.equal(releases, 2);
    peers.length = 0;
    await assert.rejects(net.pullThreadDeal(id('thread'), true), /No peers/);
  });


  test(`${variant} record chain follows record CIDs when responses arrive out of order`, async () => {
    const Client = methods(fileFor, 'DBGrpcClient', ['sortRecordsChain']);
    const client = new Client();
    const record = (name, previous) => ({
      cid: () => id(name), blockID: () => id('event-' + name),
      prevID: () => previous ? id(previous) : undefined,
    });
    const first = record('a');
    const second = record('b', 'a');
    const third = record('c', 'b');
    const sorted = await client.sortRecordsChain([third, first, second]);
    assert.deepEqual(Array.from(sorted, entry => entry.cid().toString()), ['a', 'b', 'c']);
  });

  test(`${variant} foreground and background sync drain short pages and reject stalled cursors`, async () => {
    for (const background of [false, true]) {
      const Network = methods(fileFor, 'Network', ['pullThreadDeal', 'updateRecordsFromPeer'], {
        Math: Object.assign(Object.create(Math), { random: () => 0.99 }),
        netPullingLimit: 500, IOS_RECORD_PULL_LIMIT: 100, peerIdFromString: id,
        peerIdFromString$1: id, peerId: { peerIdFromString: id },
      });
      const net = new Network();
      let counter = 0;
      let requests = 0;
      let stalled = false;
      const peer = id('peer');
      net.getRecordSyncMutex = mutex;
      net.syncThreadHeadsFromPeer = async () => {};
      net.logstore = { metadata: { async getBool(_tid, key) { return key === 'record-chain-order-repair-v2'; } } };
      net.threadOffsets = async () => [{ log: { id: id('record-' + counter), counter } }, [peer]];
      net.getPeers = async () => [peer];
      net.recentFullRecordPulls = new Map();
      const getPage = async () => {
        requests++;
        return requests <= 2 || stalled
          ? { log: { counter: counter + 1, records: [{ cid: () => id('record-' + (counter + 1)) }] } }
          : {};
      };
      net.getRecords = getPage;
      net.buildGetRecordsRequest = async () => ({ req: {}, serviceKey: {} });
      net.getRecordsWithDbClient = getPage;
      net._processPulledRecords = async () => { if (!stalled) counter++; };
      net.putRecords = async () => { if (!stalled) counter++; };
      const run = () => background
        ? net.updateRecordsFromPeer(id('thread'), null, {})
        : net.pullThreadDeal(id('thread'), false);
      await run();
      assert.equal(counter, 2, 'both short pages are applied');
      assert.equal(requests, 3, 'an empty response confirms completion');
      stalled = true;
      net.syncThreadHeadsFromPeer = async () => { throw new Error('no progress'); };
      await assert.rejects(run(), /no progress|every peer/);
      assert.equal(requests, 4, 'stalled responses do not loop');
    }
  });

  test(`${variant} dispatch waits for reducers and serial reductions continue after a failure`, async () => {
    const Dispatcher = methods(fileFor, 'Dispatcher', ['dispatch'], { jsonStringify: JSON.stringify });
    const dispatcher = new Dispatcher();
    dispatcher.lock = { lock() {}, unlock() {} };
    dispatcher.store = { async newTransactionExtended() { return { async commit() {} }; } };
    const gate = deferred();
    dispatcher.reducers = [{ reduce: () => gate.promise }];
    let completed = false;
    const dispatch = dispatcher.dispatch([]).then(() => { completed = true; });
    await tick();
    assert.equal(completed, false);
    gate.resolve();
    await dispatch;
    assert.equal(completed, true);
    const DB = methods(fileFor, 'DB', ['reduce']);
    const db = new DB();
    const order = [];
    db.eventcodec = { async reduce(events) {
      order.push(events[0]);
      if (events[0] === 'failed') throw new Error('failed');
      return [];
    } };
    db.defaultIndexFunc = () => {};
    db.notifyStateChanged = () => {};
    // baseKey is a module constant used by the actual method.
    const SerialDB = methods(fileFor, 'DB', ['reduce'], { baseKey: new Key('/db/collection') });
    Object.setPrototypeOf(db, SerialDB.prototype);
    const failed = db.reduce(['failed']);
    const success = db.reduce(['success']);
    await assert.rejects(failed, /failed/);
    await success;
    assert.deepEqual(order, ['failed', 'success']);
  });
}



test('verified snapshot requires matching heads, complete stream and no local conflicts', async () => {
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const { bytesToHex } = await import('@noble/hashes/utils.js');
  const fileFor = variants[0][1];
  const Manager = methods(fileFor, 'DBManager', ['importDBStateFromReader'], {
    snapshotHash: sha256, bytesToHex, multibaseDecode: json,
  });
  const manager = new Manager();
  const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
  const { adapter, data } = memoryStore(Adapter);
  manager.dbs = new Map([['thread', { datastore: adapter, defaultIndexFunc: () => async () => {} }]]);
  const rows = ['/db/collection/apps/1|doc', '/db/event-revisions/apps/2|123'];
  const digest = 'v1:' + bytesToHex(sha256(new TextEncoder().encode(['head', ...rows, ''].join('\n'))));
  const restore = (header, lines) => manager.importDBStateFromReader(id('thread'),
    { readLine: async () => lines.shift() ?? null }, undefined, header, digest);
  await assert.rejects(restore('head', []), /digest mismatch/);
  await assert.rejects(restore('other', [...rows]), /digest mismatch/);
  data.clear();
  assert.equal(await restore('head', [...rows]), true);
  assert.ok(data.has('/db/event-revisions/apps/2'));
  assert.equal(await restore('head', [...rows]), false);
});

test('snapshot export includes revisions and excludes indexes, then imports without replay', async () => {
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const { bytesToHex } = await import('@noble/hashes/utils.js');
  const { default: multibase } = await import('multibase');
  const fileFor = variants[0][1];
  const Manager = methods(fileFor, 'DBManager', ['exportDBToFile', 'importDBStateFromReader'], {
    snapshotHash: sha256, bytesToHex, multibase, multibaseDecode: multibase.decode, textFormatLog: () => 'log',
  });
  const manager = new Manager();
  const rows = new Map([['/db/collection/apps/live', json({ name: 'live' })],
    ['/db/event-revisions/apps/live', json(20)], ['/db/event-revisions/apps/deleted', json(21)],
    ['/_index/apps', json('private')]]);
  manager.network = { getPbLogs: async () => [[{}], {}] };
  manager.dbs = new Map([['thread', { datastore: { newTransactionExtended: async () => ({
    async *queryExtended({ prefix }) {
      for (const [key, value] of rows) if (key.startsWith(prefix)) yield { key, value };
    },
    async discard() {},
  }) } }]]);
  const [, file] = await manager.exportDBToFile({}, id('thread'), '', undefined, false);
  const lines = new TextDecoder().decode(file).trimEnd().split('\n');
  const header = lines.shift();
  const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
  const { adapter, data } = memoryStore(Adapter);
  manager.dbs.set('thread', { datastore: adapter, defaultIndexFunc: () => async () => {} });
  const reader = { readLine: async () => lines.shift() ?? null };
  assert.equal(await manager.importDBStateFromReader(id('thread'), reader, undefined, header,
    'v1:' + bytesToHex(sha256(file))), true);
  rows.delete('/_index/apps');
  assert.deepEqual(data, rows);
});

test('new device can read a verified snapshot while the incremental refresh is pending', async () => {
  const fileFor = variants[0][1];
  const DC = methods(fileFor, 'DC', ['initUserDB', 'openUserDB'], { isExpectedThreadDBAbsence: () => true });
  const dc = new DC();
  dc.assertInitialized = () => {};
  dc.isIOSBrowser = () => true;
  const gate = deferred();
  let maintenance, opened = false, pulls = 0;
  dc.runPostLoginMaintenance = (_tid, task) => { maintenance = task; };
  dc.autoExpandDBSpace = async () => {};
  dc.auth = {
    refreshUserInfo: async () => [{ dbConfig: true }, null],
    decrypt: async () => [new TextEncoder().encode('thread|read|service|fid|1000|v1:hash'), null],
  };
  dc.db = {
    async getDBInfo() { return opened ? [{ id: 'thread' }, null] : [null, new Error('absent')]; },
    async syncDbFromDC(tid, name, addr, rk, sk, block, collections, file, multi, digest, ready) {
      assert.equal(block, true);
      assert.equal(digest, 'v1:hash');
      opened = true;
      ready();
      return null;
    },
    async refreshDBFromDC(tid, multi) {
      assert.equal(tid, 'thread');
      assert.equal(multi, false);
      pulls++;
      return gate.promise;
    },
  };
  const result = await dc.initUserDB([]);
  assert.equal(result[1], null);
  assert.equal(result[0].id, 'thread');
  assert.equal(pulls, 1);
  gate.resolve(null);
  await maintenance(true);
  assert.equal(pulls, 1, 'maintenance did not rescan a successful early refresh');
});

function markerStore() {
  const keys = new Set();
  return {
    async has(key) { return keys.has(String(key)); },
    async put(key) { keys.add(String(key)); },
    async delete(key) { keys.delete(String(key)); },
  };
}

function creationFixture() {
  const tid = id('thread');
  const reply = { id: tid, logs: [], addrs: ['a', 'b'].map(addr => ({ id: tid, addr })) };
  const calls = { opens: 0, releases: 0, delays: [], warnings: [] };
  const Manager = methods(variants[0][1], 'DBManager', ['newDB', 'newDBFromAddr', 'pullInitial', 'pullThreadBackground'], {
    newGrpcClient: () => ({ requestThreadID: () => String(tid), createThread: () => reply }),
    SymmetricKey: { fromString: String }, ThreadKey: class { defined() { return false; } },
    ThreadToken: class {}, Type: {}, extractPeerIdFromMultiaddr: () => id('creator'),
    uint32ToLittleEndianBytes: () => [], uint64ToLittleEndianBytes: () => [],
    isValidName: () => true, pullThreadBackgroundTimeout: 1,
    ThreadDb: { newDB: () => { calls.opens++; return { connector: {}, datastore: markerStore() }; } },
    Errors: { ErrDBExists: new Error('db already exists') },
    setTimeout: (resolve, ms) => { calls.delays.push(ms); resolve(); },
    console: { ...quietConsole, warn: (...args) => calls.warnings.push(args) },
  });
  const manager = new Manager();
  Object.assign(manager, {
    connectedDc: { client: {}, nodeAddr: 'creator' }, chainUtil: { getBlockHeight: () => 1 },
    decodeThreadId: () => tid, getLogKey: () => ({}), context: { sign: () => [], publicKey: {}, dbManager: manager },
    dbs: new Map(), attachSnapshotThread: async () => false, wrapDB: () => [{}, {}, null],
    dc: { acquireBackgroundTransport: async () => () => { calls.releases++; } },
    network: {},
  });
  return { manager, calls, reply };
}

test('new account binds one DB before the first pull finishes and retries without reopening', async () => {
  const { manager, calls } = creationFixture();
  const gate = deferred();
  const pulls = [];
  manager.network.pullThread = async tid => {
    pulls.push(String(manager.dbs.get(String(tid)).connector.creator.peer));
    if (pulls.length === 1) {
      await gate.promise;
      throw new Error('No peers available for database synchronization');
    }
  };
  const DC = methods(variants[0][1], 'DC', ['initUserDB', 'openUserDB']);
  const bindings = [];
  const dc = Object.assign(new DC(), {
    assertInitialized() {}, auth: { refreshUserInfo: () => [{}, null] },
    util: { createSymmetricKey: () => 'key' },
    db: { newDB: manager.newDB.bind(manager), getDBInfo: thread => [{ id: thread }, null] },
    setUserDefaultDB: async (_dc, thread) => { bindings.push(thread); return true; },
  });
  const [[info, err], second] = await Promise.all([dc.initUserDB([]), dc.initUserDB([])]);
  assert.equal(second[0], info);
  assert.equal(err, null);
  assert.equal(info.id, 'thread');
  assert.deepEqual(bindings, ['thread']);
  assert.deepEqual(pulls, ['creator']);
  gate.resolve();
  await tick();
  assert.deepEqual(pulls, ['creator', 'creator']);
  assert.equal(calls.opens, 1);
  assert.equal(calls.releases, 2);
  assert.equal(calls.warnings.length, 0);
});

test('the creator can receive the first push only until chain publication or session change', async () => {
  const sent = [];
  const Network = methods(variants[0][1], 'Network', ['getPeers', 'getConnector', '_doPushRecord'], {
    hexToUtf8: text => text, peerIdFromString: id,
    DBClient: class { constructor(peer) { this.peer = peer; } async pushRecordToPeer() { sent.push(String(this.peer)); } },
  });
  const { manager } = creationFixture();
  const net = manager.network = Object.assign(new Network(), {
    context: manager.context, hostID: 'local', dcChain: { getObjNodes: async () => undefined },
    getClient: async peer => [peer, null], pullThread: async () => {},
  });
  const [thread, error] = await manager.newDB('db', 'read', 'service', []);
  assert.equal(error, null);
  const connector = manager.dbs.get(thread).connector;
  net.connectors = { thread: connector };
  const creator = connector.creator;
  const push = () => net._doPushRecord(id(thread), id('writer'), {}, 1);
  await push();
  net.dcChain.getObjNodes = async () => { throw new Error('chain temporarily unavailable'); };
  await push();
  net.dcChain.getObjNodes = async () => ['0xpublished'];
  await push();
  assert.deepEqual(sent, ['creator', 'creator', 'published']);
  assert.equal(connector.creator, undefined);
  net.dcChain.getObjNodes = async () => undefined;
  await assert.rejects(push(), /No peers/);
  for (const override of [{ owner: {} }, { expiresAt: 0 }, { peer: id('local') }]) {
    connector.creator = { ...creator, ...override };
    await assert.rejects(push(), /No peers/);
  }
});

test('login rejects damaged configuration and never binds a stale account after a switch', async () => {
  const DC = methods(variants[0][1], 'DC', ['initUserDB', 'openUserDB']);
  let creates = 0, binds = 0;
  const started = deferred(), gate = deferred();
  const dc = Object.assign(new DC(), {
    assertInitialized() {}, publicKey: {}, dbThreadId: '',
    auth: { refreshUserInfo: () => [{ dbConfig: true }, null],
      decrypt: () => [new TextEncoder().encode('thread||service'), null] },
    util: { createSymmetricKey: () => 'key' },
    db: { async newDB() { creates++; started.resolve(); return gate.promise; } },
    async setUserDefaultDB() { binds++; return true; },
  });
  assert.match(String((await dc.initUserDB([]))[1]), /配置不完整/);
  assert.equal(creates, 0);
  dc.auth.refreshUserInfo = () => [{}, null];
  const login = dc.initUserDB([]);
  await started.promise;
  dc.publicKey = {};
  dc.dbThreadId = 'other-account';
  gate.resolve(['old-thread', null]);
  assert.match(String((await login)[1]), /切换/);
  assert.equal(binds, 0);
  assert.equal(dc.dbThreadId, 'other-account');
});

test('background creation retries are bounded and stop when the DB is replaced', async () => {
  for (const replace of [false, true]) {
    const { manager, calls } = creationFixture();
    manager.network.pullThread = async () => {
      if (replace) manager.dbs.set('thread', {});
      throw new Error('offline');
    };
    const [thread, err] = await manager.newDB('db', 'rk', 'sk', []);
    assert.equal(err, null);
    assert.equal(thread, 'thread');
    await tick();
    assert.equal(calls.opens, 1);
    assert.equal(calls.releases, replace ? 1 : 3);
    assert.equal(calls.warnings.length, replace ? 0 : 1);
    if (!replace) assert.deepEqual(calls.delays, [1000, 3000]);
  }
});

test('creation preserves the original blocking error after registration across multiple addresses', async () => {
  for (const reuse of [false, true]) {
    const { manager, calls, reply } = creationFixture();
    if (reuse) manager.attachSnapshotThread = async () => true;
    else reply.logs.push({ head: { counter: 1 } });
    const failure = new Error('remote history unavailable');
    manager.network.pullThread = async () => { throw failure; };
    const [thread, err] = await manager.newDB('db', 'rk', 'sk', []);
    assert.equal(thread, '');
    assert.equal(err, failure);
    assert.equal(calls.opens, 1);
  }
});

test('only fresh verified login snapshots can bypass the blocking network pull', async () => {
  const Manager = methods(variants[0][1], 'DBManager', ['newDBFromAddr', 'pullInitial'], {
    createContext() {}, PullTimeout: 1, pullThreadBackgroundTimeout: 1,
    FileManager: class { async createSeekableFileStream() { return { createReadableStream() {}, getSize() { return 123; } }; } },
  });
  for (const [verified, login] of [[true, true], [false, true], [true, false]]) {
    const manager = new Manager();
    manager.dc = { dcNodeClient: {} };
    manager.context = {};
    manager.dbs = new Map();
    const db = { datastore: markerStore() };
    manager.preloadDBFromReader = async () => { manager.dbs.set('thread', db); return verified; };
    let ready = false;
    manager.network = { async pullThread() { throw new Error('slow peer failed'); } };
    const open = manager.newDBFromAddr({ id: id('thread') }, { defined: () => false },
      { fid: 'snapshot', block: true }, login ? () => { ready = true; } : undefined);
    if (verified && login) assert.equal(await open, db);
    else await assert.rejects(open, /slow peer failed/);
    assert.equal(ready, verified && login);
  }
});

test('empty and snapshot pulls commit forward pages before checking the final remote head', async () => {
  const Network = methods(variants[0][1], 'Network', ['pullThreadDeal'], {
    netPullingLimit: 500, IOS_RECORD_PULL_LIMIT: 100,
  });
  for (const start of [0, 1000000]) {
    const net = new Network(), peer = id('peer'), events = [];
    let cursor = start;
    net.getRecordSyncMutex = mutex;
    net.getPeers = async () => [peer];
    net.threadOffsets = async (_tid, initial) => {
      if (initial) initial.empty = start === 0;
      return [{ log: { id: cursor ? id(String(cursor)) : undefined, counter: cursor } }, [peer]];
    };
    net.historyComplete = async () => !!start;
    net.getConnector = () => [null, false];
    net.recentFullRecordPulls = new Map();
    net.logstore = { metadata: { async getBool() { return false; }, async putBool() { events.push('mark'); } } };
    net.getRecords = async (_peers, _tid, offsets, limit) => {
      assert.equal(limit, 100);
      assert.equal(offsets.log.counter, cursor);
      events.push('page');
      return cursor < start + 2 ? { log: { records: [{}] } } : {};
    };
    net._processPulledRecords = async () => { cursor++; events.push('commit'); };
    net.syncThreadHeadsFromPeer = async () => { events.push('check'); };
    await net.pullThreadDeal(id('thread'));
    assert.deepEqual(events, ['page', 'commit', 'page', 'commit', 'page', 'check', 'mark']);
  }
});

test('snapshot batches guard every revision, preserve concurrent deletes and retry other indexes', async () => {
  const fileFor = variants[0][1];
  const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
  const Manager = methods(fileFor, 'DBManager', ['importDBStateFromReader'], { multibaseDecode: json });
  const manager = new Manager();
  const { data, adapter } = memoryStore(Adapter);
  const doc = '/db/collection/apps/', rev = '/db/event-revisions/apps/';
  let commits = 0;
  const transaction = adapter.store.db.transaction;
  adapter.store.db.transaction = () => { commits++; return transaction(); };
  let changed = false;
  manager.dbs = new Map([['thread', { datastore: adapter, defaultIndexFunc: () => async (_, key, txn) => {
    await txn.put(new Key('/index/' + key.name()), json(key.name()));
    if (key.name() === '40' && !changed) {
      changed = true;
      data.set(rev + '39', json('deleted'));
    }
  } }]]);
  const lines = [];
  for (let i = 0; i < 65; i++) lines.push(rev + i + '|old', doc + i + '|document');
  await manager.importDBStateFromReader(id('thread'), { readLine: async () => lines.shift() ?? null });
  assert.equal(readJSON(data.get(rev + '39')), 'deleted');
  assert.equal(data.has(doc + '39'), false);
  assert.equal(data.has('/index/39'), false);
  for (let i = 0; i < 65; i++) {
    if (i === 39) continue;
    assert.equal(readJSON(data.get(doc + i)), 'document');
    assert.equal(readJSON(data.get(rev + i)), 'old');
    assert.equal(readJSON(data.get('/index/' + i)), String(i));
  }
  assert.ok(commits < 40, 'only the affected batch retried one row at a time');
});

test('a snapshot upload is confirmed only after reading back this exact account configuration', async () => {
  const DC = methods(variants[0][1], 'DC', ['setUserDefaultDB', 'checkSetUserDefaultDB'], {
    setTimeout(fn, ms) {
      if (ms === 1000) return queueMicrotask(fn);
      return setTimeout(fn, ms);
    },
  });
  const dc = new DC();
  const uploaded = Uint8Array.of(1, 2, 3);
  const previous = Uint8Array.of(1, 2, 4);
  let reads = 0;
  dc.auth = {
    async submitUserDefaultDB() { throw new Error('submission failed'); },
    async refreshUserInfo() {
      reads++;
      return [{ dbConfig: 'present', dbConfigRaw: reads < 3 ? previous : uploaded.slice() }, null];
    },
  };
  const publish = () => dc.setUserDefaultDB(dc, 'thread', 'read', 'service', 'fid|1000|v1:hash');
  assert.equal(await publish(), false);
  assert.equal(reads, 0);
  dc.auth.submitUserDefaultDB = async () => uploaded;
  assert.equal(await publish(), true);
  assert.equal(reads, 3);
  dc.auth.refreshUserInfo = async () => [{ dbConfig: 'present', dbConfigRaw: previous }, null];
  assert.equal(await publish(), false);
});

test('a stalled snapshot confirmation stops polling without overlapping chain reads', async () => {
  const DC = methods(variants[0][1], 'DC', ['checkSetUserDefaultDB'], {
    setTimeout(fn, ms) { assert.equal(ms, 20000); queueMicrotask(fn); },
  });
  const dc = new DC();
  let reads = 0;
  dc.auth = { async refreshUserInfo() { reads++; return new Promise(() => {}); } };
  assert.equal(await dc.checkSetUserDefaultDB(dc, Uint8Array.of(1)), false);
  assert.equal(reads, 1);
});

test('snapshot files are checked before registering a thread or writing any documents', async () => {
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const { bytesToHex } = await import('@noble/hashes/utils.js');
  const Manager = methods(variants[0][1], 'DBManager', ['stageSnapshot', 'preloadDBFromReader'], {
    Response, TransformStream, snapshotHash: sha256, bytesToHex,
  });
  const manager = new Manager();
  manager.dbs = new Map();
  let attached = 0;
  manager.attachSnapshotThread = async () => { attached++; throw new Error('registered'); };
  const bytes = new TextEncoder().encode('log\n' + '/db/collection/items/1|data\n'.repeat(65));
  const digest = 'v1:' + bytesToHex(sha256(bytes));
  const stream = data => new ReadableStream({ start(controller) {
    controller.enqueue(data.slice(0, 2));
    controller.enqueue(data.slice(2));
    controller.close();
  } });
  const open = (source, snapshotDigest) => manager.preloadDBFromReader({},
    source, { id: id('thread') }, { defined: () => false }, { snapshotDigest }, bytes.length);
  await assert.rejects(open(stream(bytes.slice(0, -1)), undefined), /Incomplete snapshot/);
  await assert.rejects(open(stream(bytes.slice(0, -1)), digest), /Incomplete snapshot/);
  await assert.rejects(open(stream(bytes), 'v1:bad'), /Invalid snapshot digest/);
  const tampered = bytes.slice();
  tampered[15] ^= 1;
  await assert.rejects(open(stream(tampered), digest), /digest mismatch/);
  await assert.rejects(open(new ReadableStream({ start(c) { c.error(new Error('interrupted')); } }), digest), /interrupted/);
  assert.equal(attached, 0);
  await assert.rejects(open(stream(bytes), digest), /registered/);
  assert.equal(attached, 1);
});

test('a failed local reducer blocks snapshot export until the signed record is applied on reopen', async () => {
  const Network = methods(variants[0][1], 'Network', [
    'createRecord', 'getPbLogs', 'restorePendingApplications',
  ], { peerIdFromString: id, logToProto: async log => log });
  const net = new Network();
  const tid = id('thread'), lid = id('writer'), cid = id('record');
  let pending, locked = false, invalid = true, applications = 0;
  net.context = { publicKey: {} };
  net.server = {};
  net.getConnectorProtected = () => [null, true];
  net.getOrCreateLog = async () => ({ id: lid });
  net.currentHead = async () => ({ counter: 0 });
  net.newRecord = async () => ({ cid: () => cid });
  net.withThreadWriteLock = async (_, run) => {
    locked = true;
    try { return await run(); } finally { locked = false; }
  };
  net.logstore = {
    getThread: async () => ({ logs: [{ id: lid }] }),
    headBook: {
      async setHead(_tid, _lid, head, _previous, queuePush, queueApply) {
        assert.equal(queuePush, true);
        assert.equal(queueApply, true);
        pending = { logId: 'writer', head };
      },
      async pendingApplications() { return pending ? [pending] : []; },
      async acknowledgeApplication(_tid, _lid, record) {
        assert.equal(record, 'record');
        pending = undefined;
      },
    },
  };
  net.pushRecord = async () => {};
  await assert.rejects(net.createRecord(tid, {}, { apply: async () => {
    assert.equal(locked, false);
    await assert.rejects(net.getPbLogs(tid, true), /deferred/);
    throw new Error('reducer failed');
  } }), /reducer failed/);
  assert.equal((await net.getPbLogs(tid))[0].length, 1);
  const connector = { async handleNetRecord(record) {
    assert.equal(record.value().cid(), cid);
    applications++;
  } };
  net.getConnector = () => [connector, true];
  net.getRecord = async () => ({ cid: () => cid, async getBlock() {}, async verify() {
    if (invalid) return new Error('bad signature');
  } });
  net.logVerificationKey = async () => ({});
  await assert.rejects(net.restorePendingApplications(tid, connector), /bad signature/);
  assert.equal(applications, 0);
  await assert.rejects(net.getPbLogs(tid, true), /deferred/);
  invalid = false;
  await net.restorePendingApplications(tid, connector);
  await net.restorePendingApplications(tid, connector);
  assert.equal(applications, 1);
  assert.equal((await net.getPbLogs(tid, true))[0].length, 1);
});

test('reimporting the same verified snapshot repairs missing revisions only for unchanged documents', async () => {
  const fileFor = variants[0][1];
  const Adapter = methods(fileFor, 'IDBDatastoreAdapter', ['newTransactionExtended']);
  const { adapter, data } = memoryStore(Adapter);
  const Manager = methods(fileFor, 'DBManager', ['importDBStateFromReader'], { multibaseDecode: json });
  const manager = new Manager();
  const doc = '/db/collection/apps/', rev = '/db/event-revisions/apps/';
  data.set(doc + 'same', json('previous'));
  data.set(doc + 'edited', json('local'));
  data.set(rev + 'deleted', json('later'));
  const lines = ['same', 'edited', 'deleted'].flatMap(k => [doc + k + '|previous', rev + k + '|snapshot']);
  const db = { datastore: adapter, defaultIndexFunc: () => async () => assert.fail('must not rebuild existing rows') };
  await manager.importDBStateFromReader(id('thread'), { readLine: async () => lines.shift() ?? null },
    undefined, undefined, undefined, db, true);
  assert.equal(readJSON(data.get(rev + 'same')), 'snapshot');
  assert.equal(readJSON(data.get(doc + 'edited')), 'local');
  assert.equal(data.has(rev + 'edited'), false);
  assert.equal(data.has(doc + 'deleted'), false);
  assert.equal(readJSON(data.get(rev + 'deleted')), 'later');
});

test('resuming initial sync waits for current schemas and keeps the marker on failure', async () => {
  const Manager = methods(variants[0][1], 'DBManager', ['syncDBFromDC'], {
    peerIdFromPrivateKey: () => id('writer'), SymmetricKey: { fromString: String },
    ThreadKey: class { toString() { return 'key'; } }, pullThreadBackgroundTimeout: 1,
    Errors: { ErrorThreadIDValidation: new Error('invalid thread') },
  });
  const manager = new Manager();
  manager.decodeThreadId = async () => id('thread');
  manager.getLogKey = async () => ({});
  const events = [];
  const configs = [{ name: 'existing', schema: { title: 'different' } }, { name: 'ai_chat_list' }];
  const original = { schema: { title: 'original' } };
  const db = {
    collections: new Map([['existing', original]]),
    datastore: { has: async () => true, delete: async key => events.push(String(key)) },
    async newCollection(current) {
      assert.equal(current, configs[1]);
      await tick();
      this.collections.set(current.name, current);
      events.push('ready');
    },
  };
  manager.dbs = new Map([['thread', db]]);
  manager.network = { getThread: async () => ({ key: 'key' }), pullThread: async () => events.push('pull') };
  manager.pullThreadBackground = async () => events.push('background');
  const resume = block => manager.syncDBFromDC({}, 'thread', '', '', 'rk', 'sk', block, configs);
  assert.equal(await resume(true), null);
  assert.equal(await resume(false), null);
  assert.equal(db.collections.get('existing'), original);
  assert.deepEqual(events, ['ready', 'pull', '/initial-pull-v1', 'background']);
  events.length = 0;
  const failure = new Error('schema unavailable');
  db.collections.delete('ai_chat_list');
  db.newCollection = async () => { throw failure; };
  assert.equal(await resume(true), failure);
  assert.equal(await resume(false), failure);
  assert.deepEqual(events, []);
});

test('explicit thread sync requires one successful replica and retries a failed first peer', async () => {
  const calls = [];
  const Network = methods(variants[0][1], 'Network', ['exchange', 'exchangeWithPeer'], {
    DBClient: class {
      constructor(peer) { this.peer = peer; }
      async exchangeEdges() {
        calls.push(this.peer);
        if (this.peer === 'offline') throw new Error('offline');
      }
    },
  });
  const network = new Network();
  let peers = [];
  network.logstore = { getThread: async () => ({ logs: [] }) };
  network.restorePendingPushes = async () => {};
  network.uniquePeers = async () => [];
  network.getPeers = async () => peers;
  network.getClient = async peer => peer === 'missing' ? [null, new Error('unreachable')] : [peer, null];
  const sync = () => network.exchange(id('thread'));
  await assert.rejects(sync(), /No peers/);
  peers = ['missing'];
  await assert.rejects(sync(), /unreachable/);
  peers = ['missing', 'offline', 'ok', 'extra'];
  await sync();
  assert.deepEqual(calls, ['offline', 'ok']);
});

test('thread exchange rejects missing, unrelated and unavailable replies before applying edges', async () => {
  let reply;
  const Client = methods(variants[0][1], 'DBClient', ['exchangeEdges'], {
    Long: { fromString: BigInt }, net_pb: { pb: { ExchangeEdgesRequest: class {} } },
    DBGrpcClient: class { async exchangeEdges() { return reply(); } },
  });
  const client = new Client();
  client.client = { p2pNode: {} };
  client.localEdges = async () => ({ headsEdge: 1n, addrEdge: 0n });
  const sync = () => client.exchangeEdges([{ toBytes: () => Uint8Array.of(1) }]);
  reply = () => ({ edges: [] });
  await assert.rejects(sync(), /Missing thread/);
  reply = () => ({ edges: [{ threadID: [2] }] });
  await assert.rejects(sync(), /Unexpected thread/);
  for (const code of ['UNAVAILABLE', 'UNIMPLEMENTED']) {
    reply = () => { throw Object.assign(new Error(code), { code }); };
    await assert.rejects(sync(), new RegExp(code));
  }
});
