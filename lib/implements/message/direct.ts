import type { Libp2p, Stream } from '@libp2p/interface';
import { multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString, peerIdFromPublicKey } from '@libp2p/peer-id';
import { publicKeyFromProtobuf, publicKeyToProtobuf } from '@libp2p/crypto/keys';
import { base32 } from 'multiformats/bases/base32';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';

export const DIRECT_MESSAGE_PROTOCOL = '/dc/direct-message/1.0.0';
const MAX_BYTES = 64 * 1024;
export interface DirectMessage {
  /** Authenticated libp2p connection identity, never taken from message content. */
  peerId: string;
  topic: string;
  message: string;
}
export type DirectMessageHandler = (event: DirectMessage) => void | Promise<void>;

async function write(stream: Stream, value: unknown, signal: AbortSignal): Promise<void> {
  const body = new TextEncoder().encode(JSON.stringify(value));
  if (body.length > MAX_BYTES) throw new Error('Direct message exceeds 64 KiB');
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length);
  frame.set(body, 4);
  if (!stream.send(frame)) await stream.onDrain({ signal });
}

async function read(stream: Stream): Promise<any> {
  // One request or ACK per stream direction. Never assume a network chunk is a frame.
  const buffer = new Uint8Array(MAX_BYTES + 4);
  let size = 0;
  for await (const chunk of stream) {
    const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
    if (size + bytes.length > buffer.length) throw new Error('Direct message exceeds 64 KiB');
    buffer.set(bytes, size);
    size += bytes.length;
    if (size < 4) continue;
    const length = new DataView(buffer.buffer).getUint32(0);
    if (length > MAX_BYTES) throw new Error('Direct message exceeds 64 KiB');
    if (size >= length + 4) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(4, length + 4)));
  }
  throw new Error('Direct message stream ended before a complete frame');
}

/** Online messages over the existing DC/libp2p node. No msgbox, polling or RTM. */
export class DirectMessageClient {
  private node: Libp2p;
  private handlers = new Map<string, Set<DirectMessageHandler>>();
  private streams = new Set<Stream>();
  private started: Promise<void> | null = null;
  private announcements = new Set<() => void>();

  constructor(node: Libp2p) { this.node = node; }

  start(): Promise<void> {
    if (!this.started) {
      this.started = this.node.handle(DIRECT_MESSAGE_PROTOCOL, async (stream, connection) => {
        this.streams.add(stream);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        const abort = () => stream.abort(new Error('Direct message timed out'));
        controller.signal.addEventListener('abort', abort, { once: true });
        try {
          const value = await read(stream);
          if (typeof value.topic !== 'string' || !value.topic || value.topic.length > 128 || typeof value.message !== 'string') throw new Error('Invalid direct message');
          const listeners = this.handlers.get(value.topic);
          const event = { peerId: connection.remotePeer.toString(), topic: value.topic, message: value.message };
          // ACK acknowledges receipt, not business execution. Replies are separate messages.
          for (const handler of listeners || []) {
            Promise.resolve().then(() => handler(event)).catch(error => console.warn('Direct message handler failed', error));
          }
          await write(stream, { received: !!listeners?.size }, controller.signal);
          await stream.close({ signal: controller.signal });
        } catch (error) {
          stream.abort(error instanceof Error ? error : new Error(String(error)));
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', abort);
          this.streams.delete(stream);
        }
      }, { maxInboundStreams: 16, maxOutboundStreams: 16, runOnLimitedConnection: true });
    }
    return this.started;
  }

  private async identityCID(identity: string) {
    if (!identity || identity.length > 1024) throw new Error('Invalid direct identity');
    // multiformats 13/14 share the CID binary interface; libp2p's newer types
    // narrow its byte buffers to ArrayBuffer. This CID uses only local bytes.
    return CID.createV1(0x55, await sha256.digest(new TextEncoder().encode('/dc/direct-identity/v1/' + identity))) as unknown as Parameters<Libp2p['contentRouting']['provide']>[0];
  }

  /** Discovery hints only: applications MUST authenticate the discovered wallet and peer. */
  async announceIdentity(identity: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<() => void> {
    const cid = await this.identityCID(identity);
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 10000)]) : AbortSignal.timeout(options.timeoutMs ?? 10000);
    await this.node.contentRouting.provide(cid, { signal });
    const off = () => {
      if (!this.announcements.delete(off)) return;
      void this.node.contentRouting.cancelReprovide(cid).catch(() => {});
    };
    this.announcements.add(off);
    return off;
  }

  async findIdentity(identity: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Array<{ peerId: string; addresses: string[] }>> {
    const cid = await this.identityCID(identity);
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 5000)]) : AbortSignal.timeout(options.timeoutMs ?? 5000);
    const found = new Map<string, { peerId: string; addresses: string[] }>();
    try {
      for await (const provider of this.node.contentRouting.findProviders(cid, { signal })) {
        const peerId = provider.id.toString();
        if (peerId !== this.getPeerId()) found.set(peerId, { peerId, addresses: provider.multiaddrs.map(address => address.toString()) });
        if (found.size >= 16) break;
      }
    } catch (error) {
      if (options.signal?.aborted || !found.size) throw error;
    }
    return [...found.values()];
  }

  getPublicKey(): string {
    const key = this.node.peerId.publicKey;
    if (!key || key.type !== 'Ed25519') throw new Error('Direct messages require an Ed25519 node key');
    return base32.encode(publicKeyToProtobuf(key));
  }

  resolvePeerId(publicKey: string): string {
    const key = publicKeyFromProtobuf(base32.decode(publicKey));
    if (key.type !== 'Ed25519' || base32.encode(publicKeyToProtobuf(key)) !== publicKey) throw new Error('Invalid DC public key');
    return peerIdFromPublicKey(key).toString();
  }

  getPeerId(): string { return this.node.peerId.toString(); }
  getAddresses(): string[] { return this.node.getMultiaddrs().map(address => address.toString()); }

  on(topic: string, handler: DirectMessageHandler): () => void {
    if (!topic || topic.length > 128) throw new Error('Invalid direct message topic');
    const handlers = this.handlers.get(topic) || new Set<DirectMessageHandler>();
    handlers.add(handler);
    this.handlers.set(topic, handlers);
    return () => {
      handlers.delete(handler);
      if (!handlers.size) this.handlers.delete(topic);
    };
  }

  async send(target: string, topic: string, message: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    if (!target || !topic || topic.length > 128 || typeof message !== 'string') throw new Error('Invalid direct message');
    // Reject oversized messages before dialing.
    if (new TextEncoder().encode(JSON.stringify({ topic, message })).length > MAX_BYTES) throw new Error('Direct message exceeds 64 KiB');
    await this.start();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) controller.abort();
    const timer = setTimeout(cancel, options.timeoutMs ?? 10000);
    let stream: Stream | undefined;
    const abort = () => stream?.abort(new Error('Direct message cancelled or timed out'));
    controller.signal.addEventListener('abort', abort, { once: true });
    try {
      const peer = target.startsWith('/') ? multiaddr(target) : peerIdFromString(target.startsWith('b') ? this.resolvePeerId(target) : target);
      stream = await this.node.dialProtocol(peer, DIRECT_MESSAGE_PROTOCOL, { signal: controller.signal, runOnLimitedConnection: true });
      this.streams.add(stream);
      await write(stream, { topic, message }, controller.signal);
      const reply = await read(stream);
      if (reply.received !== true) throw new Error('Peer has no direct message listener for this topic');
      await stream.close({ signal: controller.signal });
    } catch (error) {
      stream?.abort(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      controller.signal.removeEventListener('abort', abort);
      if (stream) this.streams.delete(stream);
    }
  }

  async close(): Promise<void> {
    if (this.started) await this.started;
    for (const off of [...this.announcements]) off();
    for (const stream of this.streams) stream.abort(new Error('Direct messaging closed'));
    this.streams.clear();
    this.handlers.clear();
    if (this.started) await this.node.unhandle(DIRECT_MESSAGE_PROTOCOL);
    this.started = null;
  }
}
