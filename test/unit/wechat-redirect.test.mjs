import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import nacl from 'tweetnacl';

const exports = {};
const cryptoExports = {};
new Function('exports', 'require', ts.transpileModule(readFileSync(new URL('../../lib/common/wechat-handoff.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText)(cryptoExports, () => nacl);
new Function('exports', 'require', ts.transpileModule(readFileSync(new URL('../../lib/common/wechat-redirect.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText)(exports, () => cryptoExports);
const { WechatRedirect, parseWechatRedirect, WECHAT_REDIRECT_TTL } = exports;
const state = 'a'.repeat(64);
const wallet = 'https://wallet.example/v1';
const login = new URL(wallet + '/login?method=wechat');
const auth = 'https://open.weixin.qq.com/connect/oauth2/authorize?' + new URLSearchParams({
  appid: 'wx-official', redirect_uri: new URL('/redirect', wallet).href, state, scope: 'snsapi_base', response_type: 'code',
});

function browser(t) {
  const records = new Map();
  let url = new URL('https://dapp.example/app?draft=hello%20world#/order/123');
  const old = globalThis.window;
  globalThis.window = {
    get location() { return url; },
    sessionStorage: {
      getItem: key => records.get(key) ?? null,
      setItem: (key, value) => records.set(key, value),
      removeItem: key => records.delete(key),
    },
    history: { replaceState(_a, _b, value) { url = new URL(value); } },
  };
  t.after(() => { globalThis.window = old; });
  return { records, navigate(value) { url = new URL(value); } };
}

test('redirect restores original route and fresh-login policy, and consumes the callback once', t => {
  const h = browser(t), original = window.location.href;
  const start = new WechatRedirect('app', wallet);
  const bridge = start.begin(auth, state, { needQuickPassword: false });
  assert.equal(bridge.pathname, '/redirect');
  assert.equal(bridge.searchParams.get('wechatRedirect'), '1');
  assert.equal(new URLSearchParams(bridge.hash.slice(1)).get('returnUrl'), original);
  h.navigate(original.replace('#', '&dc_wechat_state=' + state + '&dc_wechat_code=once#'));
  const resumed = new WechatRedirect('app', wallet);
  assert.equal(window.location.href, original);
  assert.equal(h.records.size, 0);
  assert.equal(resumed.resume().code, 'once');
  assert.equal(resumed.resume().options.needQuickPassword, false);
  assert.equal(resumed.resume().options.loginMethod, 'wechat');
  assert.equal(new WechatRedirect('app', wallet).hasCallback(), false);
  resumed.clear();
  assert.equal(resumed.hasCallback(), false);
});

for (const reason of ['expiry', 'denied', 'missing state', 'duplicate code']) {
  test(`invalid ${reason} callback cannot restore an account or loop OAuth`, t => {
    const h = browser(t);
    new WechatRedirect('app', wallet).begin(auth, state, {});
    if (reason === 'expiry') {
      const saved = JSON.parse(h.records.get('dc_wechat_pending:app'));
      saved.expires = Date.now() - 1;
      h.records.set('dc_wechat_pending:app', JSON.stringify(saved));
    }
    const url = new URL(window.location.href);
    url.searchParams.set('dc_wechat_state', reason === 'missing state' ? '' : state);
    url.searchParams.set(reason === 'denied' ? 'dc_wechat_error' : 'dc_wechat_code', 'once');
    if (reason === 'duplicate code') url.searchParams.append('dc_wechat_code', 'twice');
    h.navigate(url);
    const resumed = new WechatRedirect('app', wallet);
    assert.throws(() => resumed.resume(), /微信/);
    assert.equal(resumed.hasCallback(), false);
    assert.equal(h.records.size, 0);
    assert.equal(window.location.search.includes('dc_wechat_'), false);
  });
}

test('another app instance cannot consume this app callback', t => {
  const h = browser(t);
  new WechatRedirect('app', wallet).begin(auth, state, {});
  h.navigate('https://dapp.example/app?dc_wechat_code=once&dc_wechat_state=' + state);
  assert.equal(new WechatRedirect('different-app', wallet).hasCallback(), false);
  assert.equal(new WechatRedirect('app', wallet).resume().code, 'once');
});

test('an unrelated app with its own pending login cannot consume another app callback', t => {
  const h = browser(t);
  const otherState = 'b'.repeat(64);
  const otherAuth = new URL(auth); otherAuth.searchParams.set('state', otherState);
  new WechatRedirect('unrelated-app', wallet).begin(otherAuth.href, otherState, {});
  new WechatRedirect('app', wallet).begin(auth, state, { needQuickPassword: false });
  const callback = 'https://dapp.example/app?dc_wechat_code=once&dc_wechat_state=' + state;
  h.navigate(callback);
  const unrelated = new WechatRedirect('unrelated-app', wallet);
  assert.equal(unrelated.hasCallback(), false);
  assert.equal(unrelated.resume(), null);
  assert.equal(window.location.href, callback);
  assert.ok(h.records.has('dc_wechat_pending:unrelated-app'));
  assert.equal(new WechatRedirect('app', wallet).resume().code, 'once');
  assert.ok(h.records.has('dc_wechat_pending:unrelated-app'));
  assert.equal(h.records.has('dc_wechat_pending:app'), false);
});

test('a different wallet version cannot remove the callback belonging to the configured wallet', t => {
  const h = browser(t);
  new WechatRedirect('app', wallet).begin(auth, state, {});
  const callback = 'https://dapp.example/app?dc_wechat_code=once&dc_wechat_state=' + state;
  h.navigate(callback);
  assert.equal(new WechatRedirect('app', wallet + '-other').hasCallback(), false);
  assert.equal(window.location.href, callback);
  assert.equal(new WechatRedirect('app', wallet).resume().code, 'once');
});

test('an unknown state is never exchanged and does not delete the pending authorization', t => {
  const h = browser(t);
  new WechatRedirect('app', wallet).begin(auth, state, {});
  const callback = 'https://dapp.example/app?dc_wechat_code=untrusted&dc_wechat_state=' + 'b'.repeat(64);
  h.navigate(callback);
  assert.equal(new WechatRedirect('app', wallet).hasCallback(), false);
  assert.equal(window.location.href, callback);
  assert.ok(h.records.has('dc_wechat_pending:app'));
});

test('authorization handoff rejects external, wrong-state and wrong-version callbacks', () => {
  for (const [key, value] of [
    ['redirect_uri', 'https://evil.example/login'],
    ['redirect_uri', 'https://wallet.example/old/login'],
    ['redirect_uri', 'https://wallet.example/old/redirect'],
    ['redirect_uri', 'https://wallet.example/v1/home'],
    ['state', 'b'.repeat(64)], ['scope', 'snsapi_login'], ['scope', 'snsapi_base,snsapi_userinfo'],
  ]) {
    const url = new URL(auth); url.searchParams.set(key, value);
    assert.throws(() => parseWechatRedirect(url.href, state, login), /Invalid/);
  }
  assert.throws(() => parseWechatRedirect(auth.replace('open.weixin.qq.com', 'evil.example'), state, login), /Invalid/);
});

test('an authorization captured before expiry cannot be resumed after a delayed DApp initialization', t => {
  const h = browser(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  new WechatRedirect('app', wallet).begin(auth, state, {});
  h.navigate('https://dapp.example/app?dc_wechat_code=once&dc_wechat_state=' + state);
  const resumed = new WechatRedirect('app', wallet);
  t.mock.method(Date, 'now', () => now + WECHAT_REDIRECT_TTL + 1);
  assert.throws(() => resumed.resume(), /微信授权未完成或已过期/);
  assert.equal(resumed.hasCallback(), false);
});

test('handoff crypto authenticates the packet and only the initiating DApp can decrypt it', () => {
  const first = cryptoExports.createHandoffKeys(), other = cryptoExports.createHandoffKeys();
  const result = { state, origin: 'https://dapp.example', privateKey: 'test-application-key' };
  assert.notEqual(first.verifier, first.secretKey);
  const packet = cryptoExports.sealHandoff(result, first.publicKey);
  assert.throws(() => cryptoExports.openHandoff(packet, first.verifier), /authentication failed/);
  assert.equal(new TextDecoder().decode(packet).includes(result.privateKey), false);
  assert.deepEqual(cryptoExports.openHandoff(packet, first.secretKey), result);
  assert.throws(() => cryptoExports.openHandoff(packet, other.secretKey), /authentication failed/);
  packet[packet.length - 1] ^= 1;
  assert.throws(() => cryptoExports.openHandoff(packet, first.secretKey), /authentication failed/);
});

test('the new redirect stores only its original route, state and options and still accepts legacy tickets', t => {
  const h = browser(t), original = window.location.href;
  const bridge = new WechatRedirect('app', wallet).begin(auth, state, { needQuickPassword: true });
  const saved = JSON.parse(h.records.get('dc_wechat_pending:app'));
  assert.equal(saved.verifier, undefined);
  assert.equal(saved.secretKey, undefined);
  assert.equal(new URLSearchParams(bridge.hash.slice(1)).has('context'), false);
  const { verifier, secretKey } = cryptoExports.createHandoffKeys();
  h.records.set('dc_wechat_pending:app', JSON.stringify({ ...saved, verifier, secretKey }));
  const callback = new URL(original);
  callback.searchParams.set('dc_wechat_state', state);
  callback.searchParams.set('dc_wechat_ticket', 'c'.repeat(64));
  h.navigate(callback);
  const resumed = new WechatRedirect('app', wallet).resume();
  assert.equal(resumed.ticket, 'c'.repeat(64));
  assert.equal(resumed.code, '');
  assert.equal(resumed.verifier, verifier);
  assert.equal(window.location.href, original);
});

test('user consent after a DApp silent exchange resumes with server state and original options', t => {
  const h = browser(t);
  const initialUrl = window.location.href;
  const first = new WechatRedirect('app', wallet);
  first.begin(auth, state, { needQuickPassword: false }, true);
  h.navigate('https://dapp.example/app?dc_wechat_code=silent&dc_wechat_state=' + state);
  const second = new WechatRedirect('app', wallet);
  const pending = second.resume();
  assert.equal(pending.dappInitiated, true);
  const fresh = 'b'.repeat(64);
  const consent = auth.replace(state, fresh).replace('snsapi_base', 'snsapi_userinfo');
  assert.throws(() => parseWechatRedirect(consent + '&scope=snsapi_base', fresh, login), /Invalid/);
  assert.throws(() => new WechatRedirect('other', wallet).begin(consent, fresh, {}), /补充授权/);
  assert.throws(() => second.begin(consent.replace('wx-official', 'other'), fresh, {}), /补充授权/);
  assert.throws(() => second.begin(consent.replace(fresh, state), state, {}), /补充授权/);
  const bridge = second.begin(consent, fresh, pending.options);
  assert.equal(new URLSearchParams(bridge.hash.slice(1)).get('authorizationUrl'), consent);
  h.navigate('https://dapp.example/app?dc_wechat_code=confirmed&dc_wechat_state=' + fresh);
  const third = new WechatRedirect('app', wallet);
  const result = third.resume();
  const another = 'c'.repeat(64);
  assert.throws(() => third.begin(consent.replace(fresh, another), another, {}), /补充授权/);
  assert.equal(result.dappInitiated, undefined);
  assert.equal(result.state, fresh);
  assert.equal(result.code, 'confirmed');
  assert.equal(result.options.needQuickPassword, false);
  assert.equal(window.location.href, initialUrl);
});
