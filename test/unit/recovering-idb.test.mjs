import test from "node:test";
import assert from "node:assert/strict";
import { IDBDatastore } from "datastore-idb";
import { RecoveringIDBDatastore } from "../../lib/common/recovering-idb.ts";

const closed = () => new DOMException("Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.", "InvalidStateError");

async function setup(t) {
  const open = t.mock.method(IDBDatastore.prototype, "open", async function () {
    this.db = { close() {}, put() { throw closed(); } };
  });
  const store = new RecoveringIDBDatastore("test");
  await store.open();
  return { store, open };
}

test("wrapped put failures share one reopen and retry once", async t => {
  const { store, open } = await setup(t);
  const writes = [];
  open.mock.mockImplementation(async function () {
    this.db = { put: async (_, val, key) => writes.push(key) };
  });
  await Promise.all(["a", "b", "c"].map(key => store.put(key, new Uint8Array())));
  assert.equal(open.mock.callCount(), 2);
  assert.deepEqual(writes.sort(), ["a", "b", "c"]);
});

test("persistent closure is bounded and explicit close prevents resurrection", async t => {
  const { store, open } = await setup(t);
  await assert.rejects(store.put("a", new Uint8Array()), /closing/);
  await store.close();
  await assert.rejects(store.get("a"), /opened/);
  assert.equal(open.mock.callCount(), 2);
});

test("unrelated errors and cancellation do not reopen", async t => {
  const { store, open } = await setup(t);
  store.db.get = () => { throw new DOMException("Invalid key", "InvalidStateError"); };
  await assert.rejects(store.get("a"), /Invalid key/);
  await assert.rejects(store.put("x", new Uint8Array(), {signal: AbortSignal.abort()}));
  assert.equal(open.mock.callCount(), 1);
});

test("close during recovery drains the pending open without replaying writes", async t => {
  const { store, open } = await setup(t);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const close = t.mock.fn();
  open.mock.mockImplementation(async function () {
    started.resolve();
    await pending.promise;
    this.db = { close };
  });
  const write = assert.rejects(store.put("a", new Uint8Array()), /closing/);
  await started.promise;
  const stop = store.close();
  pending.resolve();
  await Promise.all([write, stop]);
  assert.equal(close.mock.callCount(), 1);
});

test("query restarts on closed key enumeration and batch recovers at transaction start", async t => {
  const { store, open } = await setup(t);
  store.db.getAllKeys = () => { throw closed(); };
  open.mock.mockImplementation(async function () {
    this.db = { getAllKeys: async () => [], transaction() { throw closed(); } };
  });
  assert.deepEqual(await Array.fromAsync(store.queryKeys({})), []);
  open.mock.mockImplementation(async function () {
    this.db = { transaction: () => ({done: Promise.resolve()}) };
  });
  await store.batch().commit();
  assert.equal(open.mock.callCount(), 3);
});
