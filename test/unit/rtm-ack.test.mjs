import assert from 'node:assert/strict';
import test from 'node:test';
import { rtmAckId } from '../../lib/modules/rtm-ack.ts';

test('RTM ACKs distinguish command envelopes sharing a prefix', () => {
  const a = JSON.stringify({ channel: 'video-cut/v1', kind: 'command', id: 'one' });
  const b = JSON.stringify({ channel: 'video-cut/v1', kind: 'command', id: 'two' });
  assert.equal(a.slice(0, 16), b.slice(0, 16));
  assert.notEqual(rtmAckId(a), rtmAckId(b));
  assert.equal(rtmAckId(a), rtmAckId(new TextEncoder().encode(a)));
  assert.equal(rtmAckId('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
