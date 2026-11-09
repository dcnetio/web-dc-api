import assert from 'node:assert/strict';
import test from 'node:test';
import { sendRTMOfflineFallback } from '../../lib/modules/rtm-offline.ts';

test('RTM offline status is returned only when mailbox storage succeeds', async () => {
  for (const [reply, expected] of [[[1, null], 'offline'], [[null, new Error('failed')], 'failed'], [[null, null], 'failed']]) {
    assert.equal(await sendRTMOfflineFallback({ sendMsgToUserBox: async () => reply }, 'peer', 'command'), expected);
  }
  assert.equal(await sendRTMOfflineFallback({ sendMsgToUserBox: async () => { throw new Error('offline'); } }, 'peer', 'command'), 'failed');
});
