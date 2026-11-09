import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { DirectMessageClient } from '../../lib/implements/message/direct.ts';

async function endpoint(t) {
  const node = await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
    transports: [tcp()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
    connectionMonitor: { enabled: false },
  });
  const messages = new DirectMessageClient(node);
  await messages.start();
  t.after(async () => { await messages.close(); await node.stop(); });
  return messages;
}

test('direct messages use authenticated DC peers, independent pages and no mailbox', async t => {
  const a = await endpoint(t);
  const b = await endpoint(t);
  let resolve;
  const received = new Promise(done => { resolve = done; });
  b.on('video-cut/v1', async event => {
    assert.equal(event.peerId, a.getPeerId());
    assert.equal(event.message, 'command');
    await b.send(event.peerId, event.topic, 'result');
  });
  a.on('video-cut/v1', event => resolve(event));
  await a.send(b.getAddresses()[0], 'video-cut/v1', 'command');
  const reply = await received;
  assert.equal(reply.peerId, b.getPeerId());
  assert.equal(reply.message, 'result');
  assert.equal(a.resolvePeerId(b.getPublicKey()), b.getPeerId());
  assert.equal(b.resolvePeerId(a.getPublicKey()), a.getPeerId());
  // Resolve the public key to the authenticated peer, using the learned route.
  await a.send(b.getPublicKey(), 'video-cut/v1', 'command');
  assert.throws(() => a.resolvePeerId('not-a-public-key'));

  await assert.rejects(a.send(b.getAddresses()[0], 'unsubscribed', 'command'), /no direct message listener/);
  await assert.rejects(a.send(b.getAddresses()[0], 'video-cut/v1', 'x'.repeat(70000)), /exceeds/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(a.send(b.getAddresses()[0], 'video-cut/v1', 'cancelled', { signal: controller.signal }));
});

test('removing a direct listener stops delivery', async t => {
  const a = await endpoint(t);
  const b = await endpoint(t);
  const off = b.on('video-cut/v1', () => assert.fail('removed listener was called'));
  off();
  await assert.rejects(a.send(b.getAddresses()[0], 'video-cut/v1', 'ignored'), /no direct message listener/);
});
