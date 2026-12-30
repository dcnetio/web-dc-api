import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { rollup } from 'rollup';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import { dedupeUmd, packageAliases } from '../../scripts/dedupe-umd.mjs';

test('UMD only shares matching releases with identical transitive dependencies', () => {
  const packages = {};
  for (const parent of ['a', 'b', 'c', 'd', 'e']) {
    const prefix = 'node_modules/@scope/' + parent + '/node_modules/';
    packages[prefix + 'multiformats'] = {
      version: parent === 'c' ? '14.0.4' : '14.0.8',
      integrity: parent === 'd' ? 'different' : 'same',
    };
    packages[prefix + 'uint8arrays'] = {
      version: '6.1.1', integrity: 'bytes', dependencies: { multiformats: '^14' },
    };
    packages[prefix + 'uint8arraylist'] = {
      version: '3.0.2', integrity: 'list', dependencies: { uint8arrays: '^6' },
    };
  }
  delete packages['node_modules/@scope/e/node_modules/multiformats'];
  const aliases = packageAliases(packages);
  assert.equal(aliases.size, 3);
  for (const name of ['multiformats', 'uint8arrays', 'uint8arraylist']) {
    assert.equal(aliases.get('node_modules/@scope/b/node_modules/' + name),
      'node_modules/@scope/a/node_modules/' + name);
  }
});

test('Rollup resolves UnixFS and libp2p CID modules separately and shares identical copies', async () => {
  const bundle = await rollup({
    input: 'test-entry',
    plugins: [
      dedupeUmd(),
      nodeResolve({ browser: true }),
      {
        name: 'check-cid-resolution',
        resolveId(id) { if (id === 'test-entry') return '\0test-entry'; },
        async load(id) {
          if (id !== '\0test-entry') return null;
          const resolveFrom = async (parent, module) => {
            const importer = fileURLToPath(new URL('../../node_modules/' + parent + '/package.json', import.meta.url));
            const result = await this.resolve(module, importer);
            assert.ok(result, parent + ' -> ' + module);
            return result.id;
          };
          const unixfs = await resolveFrom('@helia/unixfs', 'multiformats/cid');
          const libp2p = await resolveFrom('libp2p', 'multiformats/cid');
          assert.equal(unixfs, await resolveFrom('@ipld/dag-pb', 'multiformats/cid'));
          assert.equal(unixfs, await resolveFrom('ipfs-unixfs-exporter', 'multiformats/cid'));
          assert.notEqual(unixfs, libp2p);
          assert.equal(libp2p, await resolveFrom('@libp2p/crypto', 'multiformats/cid'));
          assert.notEqual(libp2p, await resolveFrom('libp2p', 'multiformats/bases/base32'));
          assert.notEqual(await resolveFrom('uint8arraylist', 'uint8arrays/concat'),
            await resolveFrom('libp2p', 'uint8arrays/concat'));
          return 'export const checked = true;';
        },
      },
    ],
  });
  await bundle.close();
});
