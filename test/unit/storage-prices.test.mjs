import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { TypeRegistry } from '@polkadot/types/create';
import ts from 'typescript';

// Exercise the real price parsing and purchase methods without starting a DC connection.
const file = new URL('../../lib/dc.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(s => ts.isClassDeclaration(s) && s.name?.text === 'DC');
const methods = new Set(['Bc_GetStoragePrices', 'getStoragePackage', 'Bc_SubscribeStorage', 'Bc_SubscribeStorageForNFTAccount', 'isEmptyAccountId']);
const code = ts.transpileModule(`class StorageClient {
  ${declaration.members.filter(member => methods.has(member.name?.getText(source))).map(member => member.getText(source)).join('\n')}
}`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
const StorageClient = new Function('sha256', 'uint8ArrayToHex', `${code}; return StorageClient;`)(
  async () => new Uint8Array(32),
  bytes => Buffer.from(bytes).toString('hex'),
);
const registry = new TypeRegistry();

function setup(raw) {
  const client = new StorageClient();
  const purchases = [];
  const chain = {
    query: { dcNode: {
      storagePackages: async () => ({ toJSON: () => raw }),
      nftToWalletAccount: async () => ({ isSome: true, unwrap: () => '0x1234' }),
    } },
    tx: { dcNode: { purchaseStorage: (...args) => { purchases.push(args); return 'transaction'; } } },
  };
  client.getChainApi = () => chain;
  client.getStorageOwnerAddress = () => '0xabcd';
  client.submitChainTransaction = async transaction => assert.equal(transaction, 'transaction');
  return { client, purchases };
}

for (const price of ['0', '1000', '10240000000000000', '10240000000000001', '340282366920938463463374607431768211455']) {
  test(`storage prices preserve u128 ${price} as a decimal string`, async () => {
    const packages = registry.createType('Vec<(u32,u64,u128,u32,u32)>', [[1, 1073741824, price, 30, 10]]);
    const { client } = setup(packages.toJSON());
    assert.deepEqual(await client.Bc_GetStoragePrices(), [{ packageId: 1, spaceSize: 1073741824, price }]);
  });
}

test('object packages normalize hex prices and retain their other fields', async () => {
  const { client } = setup([
    { packageId: 1, spaceSize: 1024, price: '0x000000000000000000246139ca800000', blockNumber: 30 },
    { packageId: 2, spaceSize: 2048, price: '10240000000000001' },
  ]);
  assert.deepEqual(await client.Bc_GetStoragePrices(), [
    { packageId: 1, spaceSize: 1024, price: '10240000000000000', blockNumber: 30 },
    { packageId: 2, spaceSize: 2048, price: '10240000000000001' },
  ]);
});

for (const proxy of [false, true]) {
  test(`${proxy ? 'NFT proxy' : 'own account'} purchase accepts a chain hex price and submits its exact decimal value`, async () => {
    const { client, purchases } = setup([[1, 1073741824, '0x000000000000000000246139ca800000', 30, 10]]);
    if (proxy) await client.Bc_SubscribeStorageForNFTAccount(1, 'test-nft');
    else await client.Bc_SubscribeStorage(1);
    assert.deepEqual(purchases, [[proxy ? '0x1234' : '0xabcd', 1, '10240000000000000']]);
  });
}
