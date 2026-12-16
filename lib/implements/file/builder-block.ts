import type { Libp2p, Stream } from "@libp2p/interface";
import type { Multiaddr } from "@multiformats/multiaddr";
import type { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";

const protocol = "/jsbuilder/block/1.0.0";
const maxBlockSize = 2 << 20;

export class MissingBuilderBlock extends Error {}

export async function verifyBuilderBlock(cid: CID, data: Uint8Array): Promise<void> {
  if (cid.multihash.code !== sha256.code || cid.multihash.size !== 32) return;
  const hash = await sha256.digest(data);
  if (!hash.digest.every((b, i) => b === cid.multihash.digest[i])) {
    throw new Error("builder block hash mismatch for " + cid);
  }
}

// One request per stream on the existing authenticated connection. Older
// builders fall back to Bitswap for the rest of this download.
export async function readBuilderBlock(
  node: Libp2p,
  peer: Multiaddr,
  cid: CID,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  if (cid.multihash.code !== sha256.code || cid.multihash.size !== 32 ||
      (cid.code !== 0x70 && cid.code !== 0x55)) return;
  let stream: Stream;
  try {
    stream = await node.dialProtocol(peer, protocol, { signal, negotiateFully: true });
  } catch (err) {
    if (!signal.aborted && (err as Error)?.name === "UnsupportedProtocolError") return;
    throw err;
  }
  const abort = () => stream.abort(new Error("builder block request cancelled"));
  // A cancelled dial may still finish and hand back a live stream.
  if (signal.aborted) {
    abort();
    throw new Error("builder block request cancelled");
  }
  signal.addEventListener("abort", abort, { once: true });
  try {
    const request = new Uint8Array(1 + cid.bytes.length);
    request[0] = cid.bytes.length;
    request.set(cid.bytes, 1);
    if (!stream.send(request)) await stream.onDrain({ signal });
    await stream.close({ signal });
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of stream) {
      length += chunk.byteLength;
      if (length > maxBlockSize + 1) throw new Error("oversized builder block");
      chunks.push(chunk.subarray());
    }
    if (!length || signal.aborted) throw new Error("incomplete builder response");
    const response = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      response.set(chunk, offset);
      offset += chunk.length;
    }
    if (response[0] === 1) throw new MissingBuilderBlock("builder missing block " + cid);
    if (response[0] !== 0) throw new Error("builder block temporarily unavailable");
    const data = response.subarray(1);
    await verifyBuilderBlock(cid, data);
    if (signal.aborted) throw new Error("builder block request cancelled");
    return data;
  } catch (error) {
    if (!signal.aborted) stream.abort(error as Error);
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
