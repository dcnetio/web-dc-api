import { Context } from "../core/core";
import {
  IThreadEvent as NetEvent,
  EventHeader as NetEventHeader,
} from "../core/event";
import { IRecord } from "../core/record";
import { SymmetricKey } from "../common/key";
import { CID } from "multiformats/cid";
import * as dagCBOR from "@ipld/dag-cbor";
import { concat } from 'uint8arrays';

function toUint8Array(value: any): Uint8Array | null {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value) && value.every(item => typeof item === "number")) return Uint8Array.from(value);
  if (typeof value === "object" && value !== null && value.type === "Buffer" && Array.isArray(value.data)) return Uint8Array.from(value.data);
  if (typeof value.length === "number") {
    try { return Uint8Array.from(value); } catch { return null; }
  }
  return null;
}

async function readBlockBytes(maybe: any): Promise<Uint8Array> {
  const resolved = await maybe;
  const directBytes = toUint8Array(resolved);
  if (directBytes) return directBytes;

  if (!!resolved && typeof resolved[Symbol.asyncIterator] === "function") {
    const chunks = [];
    for await (const chunk of resolved) {
      const u8 = toUint8Array(chunk);
      if (u8) chunks.push(u8);
    }
    return concat(chunks);
  }

  if (!!resolved && typeof resolved[Symbol.iterator] === "function") {
    const chunks = [];
    for (const chunk of resolved) {
      const u8 = toUint8Array(chunk);
      if (u8) chunks.push(u8);
    }
    return concat(chunks);
  }
  return new Uint8Array();
}

import { encodeBlock, decodeBlock } from "./coding";
import { Block, Node } from "./node";
import * as cbornode from "./node";
import { Link } from "multiformats/link";
import { IPLDNode } from "../core/core";
import { Blocks } from "helia";
import { DAGCBOR } from "@helia/dag-cbor";

// 注册 CBOR 类型
// TypeScript 不需要像 Go 一样的 init 函数中的注册
// dagCBOR 库会自动处理大多数类型

// 事件的节点结构
export interface EventObj {
  body: CID;
  header: CID;
}

// 事件头部的节点结构
interface EventHeaderObj {
  key?: Uint8Array;
}

/**
 * 创建一个新事件，包装 body 节点
 * @param dag DAG 服务
 * @param body 要封装的节点
 * @param rkey 加密密钥
 * @returns 创建的事件
 */
export async function CreateEvent(
  bstore: Blocks,
  body: Node,
  rkey: SymmetricKey
): Promise<NetEvent> {
  // 创建随机对称密钥
  const key = SymmetricKey.new();
  if (!body.rawData) {
    throw new Error("Node data is undefined");
  }
  const bodyBlock = new Block(body.rawData(), body.cid());
  // 使用密钥加密 body
  const codedBody = await encodeBlock(bodyBlock, key);

  // 序列化密钥
  const keyb = key.bytes();

  // 创建事件头部
  const eventHeader: EventHeaderObj = {
    key: keyb,
  };

  const header = await cbornode.wrapObject(eventHeader);
  const codedHeader = await encodeBlock(header, rkey);

  // 创建事件对象
  const obj: EventObj = {
    body: codedBody.cid(),
    header: codedHeader.cid(),
  };

  // 包装事件对象为 CBOR 节点
  const node = await cbornode.wrapObject(obj);
  // 添加到 DAG
  if (bstore) {
    await bstore.put(node.cid(), node.data());
    await bstore.put(codedHeader.cid(), codedHeader.data());
    await bstore.put(codedBody.cid(), codedBody.data());
  }

  // 返回事件
  return new Event(
    node,
    obj,
    new EventHeader(codedHeader, eventHeader),
    codedBody
  );
}

/**
 * 根据 CID 获取事件
 * @param ctx 上下文
 * @param dag DAG 服务
 * @param id 事件的 CID
 * @returns 获取的事件
 */
export async function GetEvent(dag: DAGCBOR, id: CID): Promise<NetEvent> {
  const blockData = await dag.get<Uint8Array>(id);
  const eventNode = await cbornode.decode(blockData);
  return EventFromNode(eventNode);
}

/**
 * 将节点解码为事件
 * @param node 要解码的节点
 * @returns 解码后的事件
 */
export async function EventFromNode(eNode: Node | Event): Promise<NetEvent> {
  if (eNode instanceof Event) return eNode;
  try {
    //取出头部
    // structuredClone strips the CID prototype from Node's object cache.
    const rawObj = dagCBOR.decode<EventObj & { Header?: CID; Body?: CID }>(eNode.rawData());
    const eventObj = {
      header: rawObj.header || rawObj.Header,
      body: rawObj.body || rawObj.Body
    } as EventObj;
    if (!CID.asCID(eventObj.header) || !CID.asCID(eventObj.body)) {
      throw new Error("Invalid event header or body CID");
    }
    const event = new Event(eNode, eventObj);
    return event;
  } catch (err) {
    throw new Error(
      `Failed to decode node into event: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * 从记录中获取事件
 * @param ctx 上下文
 * @param dag DAG 服务
 * @param rec 记录
 * @returns 获取的事件
 */
export async function EventFromRecord(
  bstore: Blocks,
  rec: IRecord,
  signal?: AbortSignal
): Promise<NetEvent> {
  try {
    const block = await rec.getBlock(bstore, signal);

    // 检查是否已经是 Event
    if (block instanceof Event) {
      return block;
    }
    return await EventFromNode(block as Node);
  } catch (err) {
    throw new Error(
      `Failed to get event from record: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * 从 DAG 服务中移除事件
 * @param ctx 上下文
 * @param dag DAG 服务
 * @param e 要移除的事件
 */
export async function RemoveEvent(
  ctx: Context,
  blockstore: Blocks,
  e: Event
): Promise<void> {
  await blockstore.delete(e.cid());
  await blockstore.delete(e.headerCID());
  await blockstore.delete(e.bodyCID());
}

/**
 * 表示事件的 IPLD 节点
 */
export class Event implements NetEvent {
  private _node: Node;
  private _obj: EventObj;
  private _header?: EventHeader;
  private _body?: Node;

  constructor(node: Node, obj: EventObj, header?: EventHeader, body?: Node) {
    this._node = node;
    this._obj = obj;
    if (header) {
      this._header = header;
    }
    if (body) {
      this._body = body;
    }
  }

  cid(): CID {
    return this._node.cid();
  }

  headerCID(): CID {
    return this._obj.header;
  }

  async getHeader(bstore: Blocks, key?: SymmetricKey, signal?: AbortSignal): Promise<NetEventHeader> {
    if (!this._header) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const blockData = await readBlockBytes((bstore as any).get(this._obj.header, { signal }));

      const headerNode = await cbornode.decode(blockData);
      if (!this._obj.header.equals(headerNode.cid())) throw new Error("Event header CID mismatch");
      this._header = new EventHeader(headerNode);
    }
    try {
      if (!this._header.isLoaded() && key) {
        const headerBlock = this._header.node();
        const decodedNode = await decodeBlock(headerBlock, key);
        const data = decodedNode.rawData();
        const rawHeader = dagCBOR.decode<any>(data);
        const header: EventHeaderObj = {
          key: rawHeader.key || rawHeader.Key
        };
        this._header.setObj(header);
      }
    } catch (err) {
      throw new Error(
        `Failed to decode header: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    return this._header;
  }

  bodyCID(): CID {
    return this._obj.body;
  }

  async getBody(bstore: Blocks, key?: SymmetricKey, signal?: AbortSignal): Promise<IPLDNode> {
    let k: SymmetricKey | null = null;

    if (key) {
      const header = await this.getHeader(bstore, key, signal);
      k = await header.key();
    }

    if (!this._body) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const block = await readBlockBytes((bstore as any).get(this._obj.body, { signal }));

      const body = await cbornode.decode(block);
      if (!this._obj.body.equals(body.cid())) throw new Error("Event body CID mismatch");
      this._body = body;
    }

    if (!k) {
      return this._body;
    } else {
      return decodeBlock(this._body, k);
    }
  }

  data(): Uint8Array {
    return this._node.data();
  }

  links(): Link[] {
    return this._node.links();
  }

  size(): number {
    return this._node.size();
  }
}

/**
 * 表示事件头部的 IPLD 节点
 */
export class EventHeader implements NetEventHeader {
  private _node: Node;
  private _obj: EventHeaderObj | null;

  constructor(node: Node, obj: EventHeaderObj | null = null) {
    this._node = node;
    this._obj = obj;
  }

  isLoaded(): boolean {
    return this._obj !== null;
  }

  setObj(obj: EventHeaderObj): void {
    this._obj = obj;
  }

  node(): Node {
    return this._node;
  }

  cid(): CID {
    return this._node.cid();
  }
  links(): Link[] {
    return this._node.links();
  }

  async key(): Promise<SymmetricKey> {
    if (!this._obj) {
      throw new Error("EventHeader object not loaded");
    }

    if (!this._obj.key) {
      throw new Error("Key is undefined");
    }

    return SymmetricKey.fromBytes(this._obj.key);
  }

  data(): Uint8Array {
    return this._node.data();
  }

  size(): number {
    return this._node.size();
  }
}
