import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import ts from 'typescript';
import { StreamWriter } from 'grpc-libp2p-client/dc-http2/stream';
import { HTTP2Parser } from 'grpc-libp2p-client/dc-http2/parser';
import { HPACK } from 'grpc-libp2p-client/dc-http2/hpack';
import { Http2Frame as F } from 'grpc-libp2p-client/dc-http2/frame';
import { ThreadID } from '@textile/threads-id';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import protobuf from 'protobufjs/minimal.js';

// Use the shipped protobuf definitions without starting the browser SDK.
const read = name => fs.readFileSync(new URL('../../lib/implements/threaddb/' + name, import.meta.url), 'utf8');
const net = new Function('$protobuf', read('pb/net_pb.js').replace(/^ *import .*$/m, '')
  .replace('export const net', 'const net').replace(/export .*$/m, '') + '\nreturn net;')(protobuf);
const source = read('net/grpcserver.ts').replace(/^ *import .*$/gm, '').replace('export class', 'class');
const { outputText } = ts.transpileModule(source, {compilerOptions: {target: ts.ScriptTarget.ES2020}});
const Server = new Function('StreamWriter','HTTP2Parser','HPACK','Http2Frame','net_pb','ThreadID','CID','RecordToProto',
  outputText + '\nreturn DCGrpcServer;')(StreamWriter, HTTP2Parser, HPACK, F, {net}, ThreadID, CID, async (_, record) => ({ recordNode: Uint8Array.of(record.index) }));

test('reverse RPC splits GetLogs, isolates streams and explicitly rejects unknown methods', async () => {
  let handler;
  const server = new Server({ handle(_, fn) { handler = fn; } }, '/dc/thread/0.0.1');
  const tid = ThreadID.fromString('bafk2s3fhlokgkf5nrudtg6mfpiej3wzy6qpdux5l6je566q5c7wwsvi');
  const raw = new Uint8Array(32).fill(7);
  const logs = [{pubKey: new Uint8Array(80000)}];
  server.setNetwork({getPbLogs: async () => [logs, {key:{service: () => ({raw})}}]});
  server.start();
  const request = key => net.pb.GetLogsRequest.encode({body:{threadID:tid.toBytes(),serviceKey:key}}).finish();
  const msg = F.createDataFrame(1, request(raw)).slice(9);
  const responses = [], errors = [], chunks = [];
  const statuses = new Map();
  const hpack = new HPACK();
  const stream = {
    abort(e) { errors.push(e); },
    send(data) {
      chunks.push(Buffer.from(data));
      return true;
    },
    async *[Symbol.asyncIterator]() {
      yield F.createHeadersFrame(1, '/net.pb.Service/GetLogs');
      yield F.createFrame(0, 0, 1, msg.slice(0, 3));
      yield F.createHeadersFrame(3, '/net.pb.Service/Unknown');
      yield F.createDataFrame(3, new Uint8Array());
      yield F.createFrame(0, 1, 1, msg.slice(3));
      await new Promise(resolve => setImmediate(resolve));
      yield F.createWindowUpdateFrame(0, 100000);
      yield F.createWindowUpdateFrame(1, 100000);
      yield F.createHeadersFrame(7, '/net.pb.Service/GetRecords');
      const req = net.pb.GetRecordsRequest.encode({body:{threadID:tid.toBytes(),serviceKey:raw}}).finish();
      yield F.createDataFrame(7, req);
      yield F.createHeadersFrame(9, '/net.pb.Service/GetLogs');
      yield F.createDataFrame(9, request(new Uint8Array(32)));
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  await handler(stream);
  assert.deepEqual(errors, []);
  // libp2p chunks are independent of HTTP/2 frame boundaries.
  const wire = Buffer.concat(chunks);
  for (let pos = 0; pos < wire.length;) {
      const size = 9 + wire.readUIntBE(pos, 3);
      const frame = wire.subarray(pos, pos + size);
      assert.equal(frame.length, size);
      pos += size;
      const id = frame.readUInt32BE(5);
      if (frame[3] === 0) responses.push(frame);
      if (frame[3] === 1) {
        const headers = hpack.decodeHeaderFields(frame.subarray(9));
        if (frame[4] & 1) statuses.set(id, headers.get('grpc-status'));
      }
  }
  assert.equal(statuses.get(3), '12');
  assert.equal(statuses.get(1), '0');
  assert.equal(statuses.get(9), '7');
  assert.equal(statuses.get(7), '0');
  assert.ok(responses.every(f => f.length <= 16384 + 9));
  const empty = responses.find(f => f.readUInt32BE(5) === 7);
  assert.deepEqual(empty.subarray(9), Buffer.alloc(5));
  const body = Buffer.concat(responses.filter(f => f.readUInt32BE(5) === 1).map(f => f.subarray(9)));
  assert.equal(body.readUInt32BE(1), body.length - 5);
  assert.deepEqual(body.subarray(5), Buffer.from(net.pb.GetLogsReply.encode({logs}).finish()));
  assert.ok(body.length > 65535);
});

test('GetRecords returns chronological pages from committed links and respects offset support', async () => {
  const server = new Server({}, '/dc/thread/0.0.1');
  const tid = ThreadID.fromString('bafk2s3fhlokgkf5nrudtg6mfpiej3wzy6qpdux5l6je566q5c7wwsvi');
  const raw = new Uint8Array(32).fill(7);
  const ID = Uint8Array.of(1, 2);
  const chain = await Promise.all([0,1,2,3,4,5,6].map(async i =>
    CID.createV1(0x55, await sha256.digest(Uint8Array.of(i)))));
  const logs = [{ID, head: chain[5].bytes, counter: 6}];
  let reads = 0;
  server.setNetwork({
    getPbLogs: async () => [logs, {key:{service: () => ({raw})}}],
    getRecord: async (_, cid) => {
      reads++;
      const index = chain.findIndex(c => c.equals(cid));
      assert.ok(index >= 0 && index <= 5);
      return { index, cid: () => chain[index], prevID: () => chain[index-1] };
    }
  });
  const call = (index, counter = 0, heads = false, serviceKey = raw, limit = 2) => {
    const logs = [{logID: ID, offset: chain[index]?.bytes, counter, limit}];
    const req = net.pb.GetRecordsRequest.encode({body:{threadID:tid.toBytes(), serviceKey, logs}}).finish();
    return server.handleUnary(F.createDataFrame(1, req).slice(9), true, heads);
  };
  const page = async (...args) => {
    const result = await call(...args);
    assert.equal(result.status, 0);
    return net.pb.GetRecordsReply.decode(result.bytes).logs;
  };
  assert.equal((await call(0, 0, false, new Uint8Array(32))).status, 7);
  assert.equal((await call(0, 0, false, raw, -1)).status, 3);
  assert.deepEqual(await page(5), []);
  assert.equal(reads, 0);
  for (const [index, counter, expected] of [[-1,0,[0,1]], [1,2,[2,3]], [3,4,[4,5]], [-1,2,[2,3]], [4,5,[5]]]) {
    const [entry] = await page(index, counter);
    assert.deepEqual(entry.records.map(r => r.recordNode[0]), expected);
    assert.equal(Number(entry.log.counter), counter + expected.length);
  }
  assert.equal((await call(6)).status, 9);
  const [head] = await page(6, 0, true);
  assert.equal(head.records.length, 0);
  assert.ok(CID.decode(head.log.head).equals(chain[5]));
});
