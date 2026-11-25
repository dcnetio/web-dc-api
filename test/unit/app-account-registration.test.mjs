import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const file = new URL('../../lib/implements/account/manager.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(s => ts.isClassDeclaration(s) && s.name?.text === 'AccountManager');
const code = ts.transpileModule(declaration.getText(source).replace('export class', 'class'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;

const parentAccount = `0x${'11'.repeat(32)}`;
const applicationAccount = `0x${'22'.repeat(32)}`;
const otherAccount = `0x${'33'.repeat(32)}`;

function setup(user) {
  const state = { user, submissions: 0, clients: [], keys: [] };
  const chainErrors = { ErrUserInfoIsNull: new Error('missing user'), ErrWalletAccountStorageIsNull: new Error('missing storage') };
  const dependencies = {
    AccountError: class extends Error {},
    ChainErrors: chainErrors,
    KeyManager: class {
      async getEd25519KeyFromMnemonic(_mnemonic, appId) {
        const raw = new Uint8Array(64).fill(appId ? 2 : 1);
        state.keys.push(raw);
        return {
          raw,
          string: () => appId ? 'application-private-key' : 'parent-private-key',
          sign: () => new Uint8Array([1]),
          publicKey: {
            raw: new Uint8Array(32).fill(appId ? 2 : 1),
            toString: () => (appId ? applicationAccount : parentAccount).slice(2),
            string: () => appId ? 'application-public' : 'parent-public',
          },
        };
      }
    },
    Client: class {
      constructor() { state.clients.push(this); this.token = ''; }
      async GetToken() { this.token = 'temporary-parent-token'; return this.token; }
      async ClearToken() { this.token = ''; }
    },
    AccountClient: class {
      async addSubPubkey() {
        state.submissions++;
        state.user = { parentAccount: state.confirmationParent || parentAccount };
      }
    },
    getPeerIdString: () => 'test-peer',
    uint32ToLittleEndianBytes: () => new Uint8Array([42, 0, 0, 0]),
  };
  const Manager = new Function(...Object.keys(dependencies), `${code}; return AccountManager;`)(...Object.values(dependencies));
  state.manager = new Manager({
    connectedDc: { nodeAddr: 'test-peer', client: { token: 'active-token' } },
    dcChain: {
      async getUserInfoWithAccount() {
        if (state.lookupError) throw state.lookupError;
        if (!state.user && state.missingError) throw state.missingError;
        return state.user;
      },
      async getBlockHeight() { return 42; },
    },
  });
  state.chainErrors = chainErrors;
  return state;
}

function assertClean(state) {
  assert.ok(state.keys.every(key => key.every(byte => byte === 0)));
  assert.ok(state.clients.every(client => client.token === ''));
  assert.equal(state.manager.context.connectedDc.client.token, 'active-token');
}

for (const recordedParent of [parentAccount, otherAccount, applicationAccount, `0x${'00'.repeat(32)}`]) {
  test(`existing application account returns its key with parent ${recordedParent.slice(0, 6)}`, async () => {
    const state = setup({ parentAccount: recordedParent });
    const [key, error] = await state.manager.generateAppAccount('dclogin', 'test mnemonic');
    assert.equal(error, null);
    assert.equal(key, 'application-private-key');
    assert.equal(state.submissions, 0);
    assert.equal(state.clients.length, 0);
    assertClean(state);
  });
}

test('creates missing accounts and confirms parent ownership', async () => {
  const state = setup(null);
  state.missingError = state.chainErrors.ErrUserInfoIsNull;
  const [key, error] = await state.manager.generateAppAccount('dclogin', 'test mnemonic');
  assert.equal(error, null);
  assert.equal(key, 'application-private-key');
  assert.equal(state.submissions, 1);
  assertClean(state);
});

test('rejects wrong parent after submitting a new registration', async () => {
  const state = setup(null);
  state.confirmationParent = otherAccount;
  const [key, error] = await state.manager.generateAppAccount('dclogin', 'test mnemonic');
  assert.equal(key, null);
  assert.match(error.message, /belongs to another parent/);
  assert.equal(state.submissions, 1);
  assertClean(state);
});

test('login does not treat a chain query failure as a missing account', async () => {
  const state = setup(null);
  state.lookupError = new Error('chain disconnected');
  const [key, error] = await state.manager.generateAppAccount('dclogin', 'test mnemonic');
  assert.equal(key, null);
  assert.equal(error, state.lookupError);
  assert.equal(state.submissions, 0);
  assertClean(state);
});

test('cancelled login never returns an existing account key', async () => {
  const state = setup({ parentAccount: otherAccount });
  const controller = new AbortController();
  controller.abort();
  const [key, error] = await state.manager.generateAppAccount('dclogin', 'test mnemonic', {
    signal: controller.signal,
  });
  assert.equal(key, null);
  assert.equal(error.name, 'AbortError');
  assert.equal(state.submissions, 0);
  assertClean(state);
});
