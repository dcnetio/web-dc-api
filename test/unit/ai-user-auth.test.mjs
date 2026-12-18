import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const src = ts.createSourceFile("manager.ts",
  readFileSync(new URL("../../lib/implements/aiproxy/manager.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true);
const method = src.statements.find(n => ts.isClassDeclaration(n) && n.name.text === "AIProxyManager")
  .members.find(n => n.name?.getText(src) === "GetUserAIProxyAuth");
const compiled = ts.transpileModule("class Manager {" + method.getText(src) + "}", {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;

async function lookup(...replies) {
  const manager = new Function("AIProxyClient", compiled + ";return new Manager()")(
    class {
      constructor(peer) { this.peer = peer; }
      async GetUserAIProxyAuth() { return [this.peer.reply, null]; }
    });
  manager.context = { publicKey: { string: () => "author" } };
  manager.dc = { connectToUserAllDcPeers: async () => replies.map(reply => ({ peerAddr: "local", reply })) };
  return manager.GetUserAIProxyAuth({ theme: "ai", themeAuthor: "author", UserPubkey: "user" });
}

const all = JSON.stringify({ authConfig: '{"No":7,"Tlim":3}', isAllPermission: true });

test("an unsynced replica cannot hide all authorization", async () => {
  for (const replies of [["", all], [all, ""]]) {
    assert.deepEqual(await lookup(...replies), [{ authConfig: [{ No: 7, Tlim: 3 }], isAllPermission: true }, null]);
  }
  assert.deepEqual(await lookup("", ""), [{ authConfig: [] }, null]);
});

test("personal records including explicit denial override all", async () => {
  assert.deepEqual(await lookup(all, "[]"), [{ authConfig: [] }, null]);
  assert.deepEqual(await lookup(all, '{"mlim":9}'), [{ authConfig: [{ mlim: 9 }] }, null]);
});

test("invalid all content cannot be mistaken for an unlimited grant", async () => {
  const [result, err] = await lookup(JSON.stringify({ authConfig: "null", isAllPermission: true }));
  assert.equal(result, null);
  assert.ok(err);
});

test("empty usage replicas do not hide accumulated all credits", async () => {
  const methods = src.statements.find(n => ts.isClassDeclaration(n) && n.name.text === "AIProxyManager")
    .members.filter(n => ["GetUserOwnAIProxyUsage", "extractLikelyJSON"].includes(n.name?.getText(src)));
  const body = ts.transpileModule("class Manager {" + methods.map(n => n.getText(src)).join("\n") + "}", {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const manager = new Function("AIProxyClient", body + ";return new Manager()")(class {
    constructor(peer) { this.peer = peer; }
    async GetUserOwnAIProxyUsage() { return [this.peer.reply, null]; }
  });
  manager.context = { publicKey: {} };
  const empty = { usageServices: {}, planUsage: {} };
  const used = { usageServices: { "": { used: 3 } }, planUsage: { "0:0": { used: 3 } } };
  const history = { ...empty, usageByGrant: { "all:0:0": { "": { used: 3 } }, "personal:0:0": { "": { used: 2 } } } };
  for (const [replies, expected] of [[[empty, history], history], [[history, empty], history], [[empty, used], used], [[empty, empty], empty], [[null, used], used]]) {
    manager.dc = { connectToUserAllDcPeers: async () => replies.map(data => ({ peerAddr: "local", reply: JSON.stringify(data) })) };
    assert.deepEqual(await manager.GetUserOwnAIProxyUsage("app", "author", "ai"), [expected, null]);
  }
});
