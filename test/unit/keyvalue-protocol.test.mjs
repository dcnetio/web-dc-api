import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../../lib/implements/keyvalue/manager.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
});
const protocol = "/dc/thread/0.0.1";
const rejected = () => Object.assign(
  new Error(`Protocol selection failed - could not negotiate ${protocol}`),
  { name: "UnsupportedProtocolError" },
);
const sdk = {};
new Function("exports", "require", outputText)(sdk, () => ({
  dc_protocol: protocol,
  KeyValueClient: class { constructor(client) { return client; } },
  getPeerIdString: addr => addr,
  Ed25519PubKey: { edPubkeyFromStr: raw => ({ raw }) },
  Direction: { Forward: 0 },
  CommentType: { KeyValue: 1 },
  sha256: async bytes => bytes,
  base32: { encode: () => "cid" },
  uint32ToLittleEndianBytes: () => new Uint8Array(4),
}));

function fixture(error, available = true) {
  const calls = [];
  const primary = {
    peerAddr: "first", token: "token",
    async getValuesWithIndex() { throw error; },
    async getValueWithKey() { throw error; },
    async getValuesWithKeys() { throw error; },
    async setKeyValue() { throw error; },
  };
  const backup = {
    peerAddr: "second", token: "",
    async GetToken(app, user) { calls.push([app, user]); this.token = "backup"; },
    async getValuesWithIndex() { return new TextEncoder().encode("[]"); },
    async getValueWithKey(...args) { calls.push(args); return new TextEncoder().encode("1"); },
    async getValuesWithKeys(...args) { calls.push(args); return null; },
    async setKeyValue() { calls.push("write"); return [0, 123]; },
  };
  const context = {
    publicKey: { string: () => "buyer", raw: "buyer" },
    getPublicKey() { return this.publicKey; },
    AccountBackupDc: { client: primary },
    sign: async () => new Uint8Array(64),
  };
  const dc = {
    connectToUserDcPeer: async () => primary,
    async connectToUserDcPeerCandidates(owner, excluded) {
      calls.push([owner, excluded]);
      return available ? [backup] : [];
    },
  };
  const manager = new sdk.KeyValueManager(dc, { getBlockHeight: async () => 1 }, context);
  return {
    calls, context, backup, manager, primary,
    read: signal => manager.getWithIndex("contract", "author", "orders", "id", "1", "", 0, 0, 1, undefined, signal),
    write: () => manager.setKeyValue("contract", "author", "orders", "1", "pending", ""),
  };
}

test("a rejected index read uses the theme owner's alternate with the buyer's identity", async () => {
  const f = fixture(rejected());
  assert.deepEqual(await f.read(), ["[]", null]);
  assert.deepEqual(f.calls, [["author", "first"], ["contract", "buyer"]]);
});

test("single and batch reads keep the theme, writer and virtual account on failover", async () => {
  const single = fixture(rejected());
  const args = ["contract", "author", "prices", "writer", "key", "virtual"];
  assert.deepEqual(await single.manager.getValueWithKey(...args), ["1", null]);
  assert.deepEqual(single.calls.at(-1), ["keyvalue_prices", "contract", "author", "writer", "key", "virtual"]);
  const batch = fixture(rejected());
  assert.deepEqual(await batch.manager.getValuesWithKeys(...args), [null, null]);
  assert.deepEqual(batch.calls, single.calls);
});

test("a response from a previous login does not reach the new account", async () => {
  const f = fixture(rejected());
  f.primary.getValuesWithIndex = async () => {
    f.context.publicKey = undefined;
    return new TextEncoder().encode("old order");
  };
  const [result, error] = await f.read();
  assert.equal(result, null);
  assert.match(error.message, /登录账号已变化/);
  assert.deepEqual(f.calls, []);
});

test("a rejected write stream uses only the signer's alternate", async () => {
  const f = fixture(rejected());
  assert.deepEqual(await f.write(), [true, 123, null]);
  assert.deepEqual(f.calls, [["buyer", "first"], ["contract", "buyer"], "write"]);
});

test("no alternate preserves the negotiation failure", async () => {
  const error = rejected();
  const f = fixture(error, false);
  assert.equal((await f.read())[1], error);
});

test("timeouts and application errors never replay a write", async () => {
  const otherProtocol = rejected();
  otherProtocol.message = otherProtocol.message.replace(protocol, "/dc/pay/1.0.0");
  for (const error of [new Error("timeout"), new Error("permission denied"), new Error(rejected().message), otherProtocol]) {
    const f = fixture(error);
    assert.equal((await f.write())[2], error);
    assert.deepEqual(f.calls, []);
  }
});

test("abort during alternate authentication stops the read", async () => {
  const controller = new AbortController();
  const f = fixture(rejected());
  f.backup.GetToken = async () => controller.abort(new Error("cancelled"));
  const [value, error] = await f.read(controller.signal);
  assert.equal(value, null);
  assert.equal(error, controller.signal.reason);
});

test("switching accounts during alternate authentication prevents the write", async () => {
  const f = fixture(rejected());
  f.backup.GetToken = async () => { f.context.publicKey = undefined; };
  const [value, , error] = await f.write();
  assert.equal(value, null);
  assert.match(error.message, /登录账号已变化/);
  assert.deepEqual(f.calls, [["buyer", "first"]]);
});

test("a second negotiation failure does not trigger another retry", async () => {
  const f = fixture(rejected());
  const error = rejected();
  f.backup.setKeyValue = async () => { throw error; };
  assert.equal((await f.write())[2], error);
  assert.deepEqual(f.calls, [["buyer", "first"], ["contract", "buyer"]]);
});
