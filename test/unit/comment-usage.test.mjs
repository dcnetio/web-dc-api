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
test('delegated publication signs the complete record and routes to the owner peer', async () => {
  const calls = [];
  const ownerPeer = {token:'', GetToken:async (app,actor)=>calls.push([app,actor])};
  const ownPeer = {token:'own'};
  let signed, route, closed, actor = 'admin';
  const Manager = loadClass('../../lib/implements/comment/manager.ts','CommentManager',{
    Ed25519PubKey:{edPubkeyFromStr:raw=>({raw})},
    uint32ToLittleEndianBytes:n=>{const data=Buffer.alloc(4);data.writeUInt32LE(n);return data},
    Errors:{ErrCommentKeyInvalid:'bad key'},
    CommentError:Error,
    CommentClient:class {
      constructor(client){route=client}
      async setObjCommentPublic(...args){calls.push(args);return 0}
    }
  });
  const manager=new Manager({
    AccountBackupDc:{client:ownPeer},publicKey:{string:()=>actor},
    dcutil:{connectToUserDcPeer:async key=>{assert.equal(key,'owner');return ownerPeer}},
    dcChain:{getBlockHeight:async()=>42},
    sign:async data=>{signed=Buffer.from(data).toString('hex');return Uint8Array.of(1)}
  });
  manager.closeTemporaryClient=async (client,temporary)=>{closed=temporary && client===ownerPeer};
  const run=(key='9/cid')=>manager.setObjCommentPublic('app','auth_demo','owner',key);
  assert.deepEqual(await run(),[0,null]);
  assert.equal(route,ownerPeer);
  assert.equal(closed,true);
  assert.deepEqual(calls[0],['app','admin']);
  assert.deepEqual(calls[1].slice(0,7),['app','auth_demo','owner',42,'admin','cid',9]);
  assert.equal(signed,'64636e65742e636f6d6d656e742e7075626c6973682e76320009000000617574685f64656d6f03000000617070050000006f776e65720500000061646d696e030000006369642a00000009000000');
  for (const key of ['0/cid','2/','9/x/y','4294967296/x']) assert.deepEqual(await run(key),[null,'bad key']);
  actor='owner';
  assert.deepEqual(await run(),[0,null]);
  assert.equal(route,ownPeer);
  assert.equal(signed,Buffer.from('auth_demoappowner\x2a\x00\x00\x00cid').toString('hex'));
});

test('comment client emits operatorPubkey only for delegated signatures',async()=>{
  let sent;
  const Client=loadClass('../../lib/implements/comment/client.ts','CommentClient',{
    Libp2pGrpcClient:class {async unaryCall(){return new Uint8Array()}},
    dcnet:{pb:{
      SetObjCommentPublicRequest:class {static encode(message){sent=message;return {finish:()=>new Uint8Array()}}},
      SetObjCommentPublicReply:{decode:()=>({flag:0})}
    }}
  });
  const client=new Client({},null,{});
  for (const actor of ['admin','owner']) {
    await client.setObjCommentPublic('app','auth_demo','owner',42,actor,'cid',9,new Uint8Array());
    assert.equal(new TextDecoder().decode(sent.themeAuthor),'owner');
    assert.equal(new TextDecoder().decode(sent.operatorPubkey),actor==='admin'?'admin':'');
  }
});
