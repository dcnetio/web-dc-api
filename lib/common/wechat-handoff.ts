import nacl from "tweetnacl";

export const hex = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
export function unhex(value: string, length: number): Uint8Array {
  if (!new RegExp(`^[a-f0-9]{${length * 2}}$`).test(value)) throw new Error("Invalid wallet handoff key");
  return Uint8Array.from(value.match(/../g)!, b => parseInt(b, 16));
}
export function createHandoffKeys() {
  const pair = nacl.box.keyPair();
  try {
    const verifier = hex(nacl.randomBytes(32));
    return { verifier, secretKey: hex(pair.secretKey), publicKey: hex(pair.publicKey), challenge: hex(nacl.hash(new TextEncoder().encode(verifier))) };
  } finally { pair.secretKey.fill(0); }
}
// Anonymous box: nonce + ephemeral public key + authenticated ciphertext.
export function sealHandoff(value: unknown, publicKey: string): Uint8Array {
  const pair = nacl.box.keyPair();
  const plain = new TextEncoder().encode(JSON.stringify(value));
  try {
    const nonce = nacl.randomBytes(24);
    const encrypted = nacl.box(plain, nonce, unhex(publicKey, 32), pair.secretKey);
    const packet = new Uint8Array(56 + encrypted.length);
    packet.set(nonce); packet.set(pair.publicKey, 24); packet.set(encrypted, 56);
    return packet;
  } finally { pair.secretKey.fill(0); plain.fill(0); }
}
export function openHandoff(packet: Uint8Array, secretKey: string): unknown {
  if (packet.length < 72 || packet.length > 16384) throw new Error("Invalid wallet handoff payload");
  const secret = unhex(secretKey, 32);
  let plain: Uint8Array | null = null;
  try {
    plain = nacl.box.open(packet.subarray(56), packet.subarray(0, 24), packet.subarray(24, 56), secret);
    if (!plain) throw new Error("Wallet handoff authentication failed");
    return JSON.parse(new TextDecoder().decode(plain));
  } finally { secret.fill(0); plain?.fill(0); }
}
