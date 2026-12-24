import { Libp2p } from "@libp2p/interface";
import { StreamWriter } from 'grpc-libp2p-client/dc-http2/stream'
import { Http2Frame } from 'grpc-libp2p-client/dc-http2/frame';
import * as net_pb from '../pb/net_pb'
import { HTTP2Parser } from "grpc-libp2p-client/dc-http2/parser";
import { HPACK } from "grpc-libp2p-client/dc-http2/hpack";
import type { Network } from './net';
import { CID } from 'multiformats/cid';
import { RecordToProto } from '../cbor/record';
import type { IRecord } from '../core/record';
import { ThreadID } from '@textile/threads-id';

const isExpectedInboundStreamClosure = (error: unknown): boolean => {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error || "");
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /(?:signal|operation|stream).*timed?\s*out|aborted|stream.*closed|closed.*stream/i.test(
      `${name} ${message}`
    )
  );
};

async function* normalizeInboundStream(source: AsyncIterable<unknown>) {
  try {
    for await (const chunk of source) {
      yield chunk;
    }
  } catch (error) {
    // Inbound diagnostic streams are routinely closed by timeout/abort when
    // the remote side goes away. End them normally so the parser can clean up
    // without producing an unhandled rejection in the host application.
    if (isExpectedInboundStreamClosure(error)) {
      const message = error instanceof Error ? error.message : String(error);
      console.debug("Inbound DC stream closed:", message);
      return;
    }
    throw error;
  }
}

type Replica = Pick<Network, 'getPbLogs' | 'getRecord' | 'bstore'>;
type Result = { status: number, bytes?: Uint8Array };

export class DCGrpcServer {
    private net: Replica | undefined;
    constructor(private libp2p: Libp2p, private protocol: string) {}

    setNetwork(net: Replica) {
        this.net = net;
    }

    start() {
      this.libp2p.handle(this.protocol, async (data: any) => {
        const stream = data.stream ?? data;
        const writer = new StreamWriter(stream.sink ?? stream);
        const parser = new HTTP2Parser(writer as unknown as ConstructorParameters<typeof HTTP2Parser>[0]);
        const hpack = new HPACK();
        // Keep request fragments and negotiated offset support scoped to one HTTP/2 stream.
        const pending = new Map<number, { chunks: Uint8Array[], size: number, records: boolean, heads: boolean }>();
        const fail = (error: Error) => stream.abort(error);
        const active = new Set<Promise<void>>();
        const track = (operation: Promise<void>) => {
          const task: Promise<void> = operation.catch(fail).finally(() => active.delete(task));
          active.add(task);
        };
        const respond = async (id: number, status: number, bytes?: Uint8Array) => {
          await writer.write(Http2Frame.createResponseHeadersFrame(id, {
            ':status': '200', 'content-type': 'application/grpc'
          }));
          if (bytes) {
            parser.registerOutboundStream(id);
            for (const frame of Http2Frame.createDataFrames(id, bytes, false)) {
              // Reserve both windows before yielding to another RPC.
              let offset = 9;
              while (offset < frame.length) {
                const { conn, stream } = parser.getSendWindows(id);
                const size = Math.min(conn, stream, frame.length - offset);
                if (size <= 0) {
                  await parser.waitForSendWindow(id, 1, 9000);
                  continue;
                }
                parser.consumeSendWindow(id, size);
                await writer.write(offset === 9 && size === frame.length - 9
                  ? frame : Http2Frame.createFrame(0, 0, id, frame.subarray(offset, offset + size)));
                offset += size;
              }
            }
          }
          parser.sendStreamWindows.delete(id);
          await writer.write(Http2Frame.createTrailersFrame(id, { 'grpc-status': String(status) }));
        };
        parser.onSettings = () => {
          void writer.write(Http2Frame.createSettingsAckFrame()).catch(fail);
        };
        parser.onHeaders = (headers, { streamId, flags }) => {
          const fields = hpack.decodeHeaderFields(headers);
          const path = fields.get(':path');
          const records = path === '/net.pb.Service/GetRecords';
          const mode = fields.get('dc-record-offset-heads-v1');
          if (!records && path !== '/net.pb.Service/GetLogs') {
            track(respond(streamId, 12));
          } else if (flags & 1) {
            track(respond(streamId, 3));
          } else {
            pending.set(streamId, { chunks: [], size: 0, records, heads: mode === "probe" || mode === "full" });
          }
        };
        parser.onData = (payload, { streamId, flags }) => {
          const request = pending.get(streamId);
          if (!request) return;
          request.size += payload.length;
          if (request.size > 4 * 1024 * 1024) {
            pending.delete(streamId);
            track(respond(streamId, 8));
            return;
          }
          if (payload.length) request.chunks.push(payload);
          if (!(flags & 1)) return;
          pending.delete(streamId);
          const message = new Uint8Array(request.size);
          let offset = 0;
          for (const chunk of request.chunks) {
            message.set(chunk, offset);
            offset += chunk.length;
          }
          track(this.handleUnary(message, request.records, request.heads).then(
            result => respond(streamId, result.status, result.bytes),
            () => respond(streamId, 13)
          ));
        };
        try {
          await parser.processStream(normalizeInboundStream(stream.source ?? stream));
        } catch (error) {
          console.warn("Error handling request:", error);
        } finally {
          await Promise.allSettled(active);
          await writer.end();
        }
      });
    }

    stop() {
      this.libp2p.stop();
    }

    private async handleUnary(message: Uint8Array, records: boolean, heads: boolean): Promise<Result> {
      // Leave time for the response within dcnode's ten-second pull deadline.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<Result>(resolve => {
        timer = setTimeout(() => {
          resolve({ status: 4 });
          controller.abort();
        }, 9000);
      });
      try {
        return await Promise.race([this.readRequest(message, records, heads, controller.signal), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }

    private async readRequest(message: Uint8Array, records: boolean, heads: boolean, signal: AbortSignal): Promise<Result> {
      const replica = this.net;
      if (!replica) return { status: 14 };
      if (message.length < 5 || message[0] !== 0 ||
          new DataView(message.buffer, message.byteOffset).getUint32(1) !== message.length - 5) {
        return { status: 3 };
      }
      let threadId: ThreadID;
      let serviceKey: Uint8Array;
      let entries: net_pb.net.pb.GetRecordsRequest.Body.ILogEntry[] = [];
      try {
        const request = records ? net_pb.net.pb.GetRecordsRequest : net_pb.net.pb.GetLogsRequest;
        const { body } = request.decode(message.subarray(5));
        if (body && 'logs' in body && Array.isArray(body.logs)) entries = body.logs;
        if (!body?.threadID || !body.serviceKey) return { status: 3 };
        threadId = ThreadID.fromBytes(body.threadID);
        serviceKey = body.serviceKey;
      } catch {
        return { status: 3 };
      }
      const [logs, info] = await replica.getPbLogs(threadId, true);
      const expected = info.key?.service()?.raw;
      if (!expected?.length || expected.length !== serviceKey.length ||
          !expected.every((byte, i) => byte === serviceKey[i])) return { status: 7 };
      if (records) return this.recordPage(replica, threadId, logs, entries, heads, signal);
      const bytes = net_pb.net.pb.GetLogsReply.encode({ logs }).finish();
      console.debug("GetLogs response", { thread: threadId.toString(), logs: logs.length, bytes: bytes.length });
      return { status: 0, bytes };
    }

    private async recordPage(replica: Replica, tid: ThreadID, logs: net_pb.net.pb.ILog[],
      entries: net_pb.net.pb.GetRecordsRequest.Body.ILogEntry[], heads: boolean, signal: AbortSignal): Promise<Result> {
      const cursors = new Map<string, { offset?: CID, limit: number, counter: number }>();
      try {
        for (const entry of entries) {
          const id = entry.logID?.join(',');
          const limit = entry.limit || 100;
          const counter = Number(entry.counter ?? 0);
          if (!id || cursors.has(id) || limit < 1 || limit > 10000 ||
              !Number.isSafeInteger(counter) || counter < 0) return { status: 3 };
          const offset = entry.offset?.length ? CID.decode(entry.offset) : undefined;
          cursors.set(id, { offset, limit, counter });
        }
      } catch {
        return { status: 3 };
      }

      const reply = new net_pb.net.pb.GetRecordsReply();

      for (const log of logs) {
        if (!log.head?.length || !log.ID?.length) continue;
        const { offset, limit, counter } = cursors.get(log.ID.join(',')) ?? { limit: 100, counter: 0 };
        let cursor: CID | undefined = CID.decode(log.head);
        if (offset && cursor.equals(offset)) continue;

        // Only follow committed links. A caller-supplied CID is never a read target.
        // Keep the oldest requested page in a ring while walking backwards.
        const page: IRecord[] = [];
        let count = 0;
        const start = !offset && counter < Number(log.counter ?? 0) ? counter : 0;
        const capacity = limit + start;
        while (cursor && (!offset || !cursor.equals(offset))) {
          if (signal.aborted) return { status: 4 };
          const record: IRecord = await replica.getRecord(tid, cursor, signal);
          if (!record.cid().equals(cursor)) return { status: 15 };
          page[count++ % capacity] = record;
          cursor = record.prevID();
        }
        if (offset && !cursor) {
          if (!heads) return { status: 9 };
          reply.logs.push({ logID: log.ID, log, records: [] });
          continue;
        }
        const records: net_pb.net.pb.Log.IRecord[] = [];
        const skip = start < count ? start : 0;
        for (let i = count - skip - 1; i >= 0 && records.length < limit; i--) {
          if (signal.aborted) return { status: 4 };
          records.push(await RecordToProto(replica.bstore, page[i % capacity]));
        }
        const base = offset ? counter : skip;
        reply.logs.push({ logID: log.ID, records, log: { ...log, counter: base + records.length } });
      }
      return { status: 0, bytes: net_pb.net.pb.GetRecordsReply.encode(reply).finish() };
    }
}
