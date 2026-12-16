import assert from 'node:assert/strict';
import test from 'node:test';
import { keys } from '@libp2p/crypto';

for (const type of ['Ed25519', 'secp256k1', 'ECDSA']) {
  test(`libp2p ${type} keys load and round-trip signatures`, async () => {
    const privateKey = await keys.generateKeyPair(type);
    const message = new TextEncoder().encode('dcapi dependency regression');
    const signature = await privateKey.sign(message);
    const publicKey = keys.publicKeyFromProtobuf(
      keys.publicKeyToProtobuf(privateKey.publicKey),
    );

    assert.equal(await publicKey.verify(message, signature), true);
    assert.equal(
      await publicKey.verify(new TextEncoder().encode('changed message'), signature),
      false,
    );
  });
}
