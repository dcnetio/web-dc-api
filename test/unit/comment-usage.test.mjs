import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function loadClass(file, name, dependencies) {
  const source = ts.createSourceFile(file, readFileSync(new URL(file, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(statement => ts.isClassDeclaration(statement) && statement.name?.text === name);
  const code = ts.transpileModule(declaration.getText(source).replace('export class', 'class'), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return new Function(...Object.keys(dependencies), `${code}; return ${name};`)(...Object.values(dependencies));
}

test('usage client preserves failures and refreshes invalid tokens once', async () => {
  for (const failure of [null, 'network failure', new Error('network failure'), 'invalid token']) {
    let calls = 0;
    let refreshes = 0;
    const Client = loadClass('../../lib/implements/comment/client.ts', 'CommentClient', {
      Libp2pGrpcClient: class {
        async unaryCall() {
          calls++;
          if (calls === 1) throw failure;
          return new Uint8Array();
        }
      },
      dcnet: { pb: {
        GetUserOffChainUsedInfoRequest: class { static encode() { return { finish: () => new Uint8Array() }; } },
        GetUserOffChainUsedInfoReply: { decode: () => ({ used: 42 }) },
      } },
      Errors: { INVALID_TOKEN: new Error('invalid token') },
    });
    const client = new Client({ GetToken: async () => { refreshes++; return 'token'; } }, null, {
      appInfo: { appId: 'app' }, getPublicKey: () => ({ string: () => 'pub' }), sign: async () => new Uint8Array(),
    });
    if (failure === 'invalid token') {
      assert.deepEqual(await client.getUserOffChainUsedInfo(), { used: 42 });
      assert.equal(calls, 2);
      assert.equal(refreshes, 1);
    } else {
      await assert.rejects(client.getUserOffChainUsedInfo(), error => error === failure);
      assert.equal(calls, 1);
      assert.equal(refreshes, 0);
    }
  }
});

test('usage manager reports missing addresses and normalizes thrown values', async () => {
  const errors = { ErrNodeAddrIsNull: new Error('missing address') };
  const Manager = loadClass('../../lib/implements/comment/manager.ts', 'CommentManager', {
    Errors: errors,
    CommentClient: class { async getUserOffChainUsedInfo() { throw 'transport failed'; } },
  });
  const context = { AccountBackupDc: { client: {} } };
  const manager = new Manager(context);
  assert.deepEqual(await manager.getUserOffChainUsedInfo(), [null, errors.ErrNodeAddrIsNull]);
  context.AccountBackupDc.nodeAddr = 'peer';
  const [value, error] = await manager.getUserOffChainUsedInfo();
  assert.equal(value, null);
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'transport failed');
});