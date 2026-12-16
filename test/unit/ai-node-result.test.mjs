import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as status from "../../lib/modules/aiproxy/task-status.ts";

// Run the real submit/poll methods with an in-memory transport and timer.
const src = ts.createSourceFile("aiproxy-module.ts",
  readFileSync(new URL("../../lib/modules/aiproxy-module.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true);
const methods = src.statements.find(n => ts.isClassDeclaration(n) && n.name.text === "AIProxyModule")
  .members.filter(n => ["GenerateAndPollAIResource", "PollAITaskResult", "ExtractAIResourceResult"].includes(n.name?.getText(src)))
  .map(n => n.getText(src)).join("\n");
const compiled = ts.transpileModule("class Client {" + methods + "}", {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;
const handle = "dcjob1.12D3KooWpeer." + "f".repeat(64);

function setup(responses, submission = { id: "provider", dcnodeTaskId: handle }) {
  let tick;
  const calls = [];
  const client = new Function(...Object.keys(status), "setInterval", "clearInterval", "logger",
    compiled + "; return new Client()")(...Object.values(status),
    fn => { tick = fn; return 1; }, () => { tick = null; }, console);
  client.DoAIProxyCall = async (_, body, refresh, cb, app, author, theme, service, headers, path) => {
    calls.push({ service, path, body, refresh });
    const obj = service === "generate" ? submission : responses.shift();
    await cb(0, JSON.stringify(obj));
    await cb(3, "");
    return [0, null];
  };
  const options = { isAsync: true, taskIdField: "id", submitServiceName: "generate",
    pollServiceName: status.NODE_RESULT_SERVICE,
    buildPollPath() { throw Error("no provider path"); },
    buildPollReqBody() { throw Error("no provider body"); } };
  return { calls, run: extra => client.GenerateAndPollAIResource({}, "generate-body", true, { ...options, ...extra }),
    tick: () => tick(), stopped: () => !tick };
}

test("submit once and read the same node order through completion", async () => {
  const c = setup([{status:"RUNNING"}, {status:"SUCCEEDED",result:{output:{video_url:"https://example.org/a.mp4"}}}]);
  let saved;
  const done = c.run({onTaskSubmitted(id){ saved = id; }});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved, handle);
  await c.tick();
  await c.tick();
  const [res, err] = await done;
  assert.equal(err, null);
  assert.equal(res.task_id, handle);
  assert.equal(res.videolist.length, 1);
  assert.equal(c.calls.length, 3);
  assert.ok(c.stopped());
  for (const call of c.calls.slice(1)) {
    assert.deepEqual(call, {service:"@dcnode/result",path:"/"+handle,body:"",refresh:false});
  }
});

test("resuming never submits again, even on review, failure or malformed success", async () => {
  for (const state of ["REVIEW","FAILED","SUCCEEDED"]) {
    const c = setup([{status:state}]);
    const done = c.run({existingTaskId:handle});
    await c.tick();
    const [,err] = await done;
    assert.ok(err);
    if (state === "REVIEW") assert.equal(err.needsReview,true);
    if (state === "FAILED") assert.equal(err.isTaskFailed,true);
    assert.equal(c.calls.length,1);
    assert.equal(c.calls[0].service,"@dcnode/result");
    assert.ok(c.stopped());
  }
});

test("unrecognized handles never fall back to a provider call", async () => {
  const c = setup([], {id:"provider"});
  assert.ok((await c.run({existingTaskId:"provider"}))[1]);
  assert.equal(c.calls.length,0);
  assert.ok((await c.run({}))[1]);
  assert.equal(c.calls.length,1);
  assert.ok(c.stopped());
});
