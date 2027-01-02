import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Only share these stateless modules in the standalone browser bundle.
// Global Rollup dedupe would force libp2p to use UnixFS's multiformats 13.
const shared = new Set([
  'multiformats', 'protons-runtime', 'uint8arrays', 'uint8arraylist',
  'uint8-varint', '@noble/hashes',
]);

export function packageAliases(packages, root) {
  const aliases = new Map();
  const canonical = new Map();
  const keys = new Map();

  // Match npm's nested / hoisted resolution, including scoped parents.
  function dependency(dir, name) {
    for (;;) {
      const path = dir ? dir + '/node_modules/' + name : 'node_modules/' + name;
      if (packages[path]) return path;
      if (!dir) return null;
      const parent = dir.lastIndexOf('/node_modules/');
      dir = parent < 0 ? '' : dir.slice(0, parent);
    }
  }

  function key(dir) {
    if (keys.has(dir)) return keys.get(dir);
    const pkg = packages[dir];
    const name = dir.split('node_modules/').at(-1);
    if (!shared.has(name) || !pkg.integrity || !pkg.version || pkg.link ||
        pkg.peerDependencies || pkg.optionalDependencies || (pkg.name && pkg.name !== name)) return null;

    // A stale local installation must never redirect imports across versions.
    if (root) {
      const manifest = resolve(root, dir, 'package.json');
      if (!existsSync(manifest)) return null;
      const installed = JSON.parse(readFileSync(manifest, 'utf8'));
      if (installed.name !== name || installed.version !== pkg.version) return null;
    }

    keys.set(dir, null); // Skip cycles and any dependency outside the allowlist.
    const children = [];
    for (const dep of Object.keys(pkg.dependencies ?? {}).sort()) {
      const path = dependency(dir, dep);
      const child = path && key(path);
      if (!child) return null;
      children.push(child);
    }
    const id = JSON.stringify([name, pkg.version, pkg.integrity, children]);
    keys.set(dir, id);
    return id;
  }

  // Prefer short paths, especially the root UnixFS CID implementation.
  const paths = Object.keys(packages).sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const dir of paths) {
    const id = key(dir);
    if (!id) continue;
    if (canonical.has(id)) aliases.set(dir, canonical.get(id));
    else canonical.set(id, dir);
  }
  return aliases;
}

export function dedupeUmd() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const lock = resolve(root, 'package-lock.json');
  let aliases;
  return {
    name: 'dedupe-umd',
    buildStart() {
      this.addWatchFile(lock);
      aliases = packageAliases(JSON.parse(readFileSync(lock, 'utf8')).packages, root);
    },
    resolveId(id, importer, { custom }) {
      // Reuse the exact export selected by node-resolve, including browser
      // conditions and side-effect metadata. Leave virtual modules untouched.
      const resolved = custom?.['node-resolve']?.resolved;
      if (resolved?.id !== id || id.includes('?') || id.includes('\0')) return null;
      const path = relative(root, id).split(sep).join('/');
      if (!path.startsWith('node_modules/')) return null;
      const match = path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\/(.+)$/);
      const target = match && aliases.get(match[1]);
      return target ? { ...resolved, id: resolve(root, target, match[2]) } : null;
    },
  };
}
