import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { rtmAckId } from '../../lib/modules/rtm-ack.ts';

// Run the actual adapter with an in-memory transport, without loading browser-only media SDKs.
const source = readFileSync(new URL('../../lib/implements/rtc/aliyun-rtc.ts', import.meta.url), 'utf8');
const adapter = {};
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
new Function('exports', 'require', compiled.outputText)(adapter, id =>
  id.endsWith('/rtm-ack') ? { rtmAckId } : {});

for (const event of ['message', 'MessageReceived']) {
  test(event + ' acknowledges only the delivered room envelope', async () => {
    const listeners = {};
    const queue = [];
    function peer(id) {
      const op = new adapter.AliyunRTCOperations();
      listeners[id] = {};
      op.authInfo = { userId: id, channelId: 'room' };
      op.rtmClient = {
        on: (name, listener) => { listeners[id][name] = listener; },
        publish: async ({ uid, message }) => {
          queue.push(() => listeners[uid][event](event === 'message'
            ? { uid: id, channelId: 'room', message }
            : { publisher: id, topic: 'room', message }));
        },
      };
      op.registerRTMListeners();
      return op;
    }
    const a = peer('A');
    peer('B');
    const [first, second] = [1, 2].map(messageId => a.sendMessageToPeer('B',
      JSON.stringify({ __rt: 'ROOM_SYNC', roomId: 'room', messageId, action: '落子' })));
    const [deliverFirst, deliverSecond] = queue.splice(0);
    deliverFirst();
    queue.shift()();
    assert.equal(await first, 'success');
    assert.equal(a.pendingAcks.size, 1);
    deliverSecond();
    queue.shift()();
    assert.equal(await second, 'success');
    assert.equal(await a.sendMessageToPeer('B', 'cursor', false), 'success');
    assert.equal(a.pendingAcks.size, 0);
    a.rtmClient.publish = async () => { throw new Error('lost'); };
    assert.equal(await a.sendMessageToPeer('B', 'cursor', false), 'failed');
  });
}
