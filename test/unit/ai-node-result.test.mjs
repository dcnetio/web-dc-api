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
  .members.filter(n => ["GenerateAndPollAIResource", "GenerateAndPollMediaResource", "PollAITaskResult", "ExtractAIResourceResult"].includes(n.name?.getText(src)))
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
  return { calls, client, run: extra => client.GenerateAndPollAIResource({}, "generate-body", true, { ...options, ...extra }),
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

test("invalid routes and empty recovery IDs cannot dispatch a paid generation", async () => {
  for (const opts of [
    {pollServiceName: undefined}, {pollServiceName: "  "}, {pollServiceName: "generate",buildPollPath:undefined},
    {existingTaskId: "  "}, {existingTaskId:"abc", pollServiceName: undefined},
    {existingTaskId:"dcjob1.invalid", pollServiceName:"other"},
  ]) {
    const c = setup([]);
    assert.ok((await c.run(opts))[1]);
    assert.equal(c.calls.length,0);
    assert.ok(c.stopped());
  }
});

test("media recovery uses the saved node handle even after a configuration change and input expiry", async () => {
  const c = setup([{status:"SUCCEEDED",result:{video_url:"https://example.org/video.mp4"}}]);
  const done = c.client.GenerateAndPollMediaResource({}, {
    protocol:"dashscope_media", requestAdapter:"dashscope_messages_media",
    existingTaskId:handle, serviceName:"generate", pollServiceName:"unrelated",
  });
  await c.tick();
  const [result,err] = await done;
  assert.equal(err,null);
  assert.equal(result.task_id,handle);
  assert.deepEqual(c.calls,[{service:status.NODE_RESULT_SERVICE,path:"/"+handle,body:"",refresh:false}]);
});

test("unknown submission results and empty completed orders are never reported as success", async () => {
  const c = setup([], {status:"FAILED"});
  assert.ok((await c.run({pollServiceName:"query"}))[1]);
  assert.equal(c.calls.length,1);
  assert.ok(c.stopped());
  assert.throws(() => status.nodeResultState({status:"SUCCEEDED",result:{}}));
  assert.equal(status.getAITaskStatusState({status:"UNSUCCESSFUL"}),"unknown");
  assert.equal(status.getAITaskStatusState({status:"REJECTED"}),"failed");
});

test("a failed status wins over an echoed resource URL",async () => {
  const c=setup([{status:"REJECTED",video_url:"https://example.org/preview.mp4"}]);
  const done=c.run({existingTaskId:"existing",pollServiceName:"query",buildPollPath:undefined,buildPollReqBody:undefined});
  await c.tick();
  const [,error]=await done;
  assert.equal(error.isTaskFailed,true);
  assert.ok(c.stopped());
});
