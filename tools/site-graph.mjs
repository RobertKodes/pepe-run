import { lstat, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

export const LIMIT = 8 * 1024 * 1024;
const vendorFiles = ['sha3.js', '_u64.js', 'utils.js', 'LICENSE'];
const modules = [
  ...['main', 'controls', 'hud', 'storage', 'session', 'render', 'audio', 'perf'].map(name => `web/js/${name}.mjs`),
  ...['catalog', 'config', 'gate', 'panels', 'projections', 'share', 'ui', 'week'].map(name => `web/js/app/${name}.mjs`),
  ...['abi', 'api', 'contract', 'index', 'pinned', 'provider', 'purchase', 'runtime'].map(name => `web/js/chain/${name}.mjs`),
  ...['encode', 'index', 'policy', 'route', 'swap'].map(name => `web/js/swap/${name}.mjs`),
  'shared/achievements/index.mjs', 'game/engine.mjs', 'game/course-rng.mjs', 'game/replay-codec.mjs',
  ...['backend/protocol', 'web/js/chain'].flatMap(root =>
    vendorFiles.map(file => `${root}/vendor/noble-hashes-1.8.0/${file}`)),
];
const assets = {
  logo: ['logo.png', 'favicon-32.png', 'apple-touch-icon.png', 'site.webmanifest', 'icon-192.png', 'icon-512.png', 'social-card.png'],
  backgrounds: ['backgrounds.png', 'backgrounds.json'],
  characters: ['characters.png', 'characters.json', 'character-effects.png', 'characters-shop.png'],
  obstacles: ['obstacles-atlas.png', 'obstacles.png', 'obstacles.json'],
  sfx: ['cues.wav', 'cues.json'],
  music: ['manifest.json', 'run.ogg', 'neon-rooftops.ogg', 'ruined-observatory.ogg', 'menu.ogg', 'game-over.ogg', 'jackpot.ogg'],
};
export const descriptor = 'deployments/chain-1.json';
export const publicInputs = Object.freeze([
  'web/index.html', 'web/css/practice.css', 'web/css/app.css', descriptor,
  ...modules, ...Object.entries(assets).flatMap(([pack, names]) => names.map(name => `media/${pack}/${name}`)),
].sort());
export const publicOutputs = Object.freeze(['index.html', ...publicInputs].sort());

export async function regularFile(root, file) {
  const pieces = file.split('/');
  let path = root;
  for (const [index, segment] of pieces.entries()) {
    path = join(path, segment);
    const stat = await lstat(path);
    if (index === pieces.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`Expected regular public input: ${file}`);
    }
  }
  return readFile(path);
}

export function localReference(file, ref) {
  if (!ref || ref.startsWith('#') || ref.startsWith('data:')) return null;
  if (/[:\\?#]/.test(ref) || ref.startsWith('/')) throw new Error(`${file}: unsupported resource ${ref}`);
  return posix.normalize(posix.join(posix.dirname(file), ref));
}

export async function checkGraph(root, { built = false } = {}) {
  const expected = new Set(built ? publicOutputs : publicInputs);
  let bytes = 0;
  for (const file of expected) {
    const contents = await regularFile(root, file);
    bytes += contents.length;
    const source = contents.toString('utf8');
    const references = [];
    if (/\.m?js$/.test(file)) {
      for (const [, ref] of source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^;'"]*?\sfrom\s*)?['"]([^'"]+)['"]/g)) {
        if (!ref.startsWith('.')) throw new Error(`${file}: nonrelative module ${ref}`);
        references.push(ref);
      }
      for (const [, ref] of source.matchAll(/['"](\.\.\/[\w./-]+\.(?:mjs|png|json|ogg|wav))['"]/g)) references.push(ref);
      for (const [, argument] of source.matchAll(/\bimport\(([^)]+)\)/g)) {
        if (file !== 'web/js/main.mjs' || argument !== 'ENGINE_URL') throw new Error(`${file}: unexpected dynamic import`);
      }
    } else if (file.endsWith('.html')) {
      if (/<base\b/i.test(source)) throw new Error(`${file}: base element forbidden by CSP`);
      for (const [, ref] of source.matchAll(/\b(?:href|src)="([^"]*)"/g)) references.push(ref);
      const deployment = /name="peperun-deployment" content="([^"]*)"/.exec(source);
      if (!deployment) throw new Error(`${file}: missing deployment meta`);
      references.push(deployment[1]);
    } else if (file.endsWith('.css')) {
      if (/@import\b/.test(source)) throw new Error(`${file}: CSS imports require explicit graph handling`);
      for (const [, ref] of source.matchAll(/url\(\s*['"]?([^)'"]+)['"]?\s*\)/g)) references.push(ref.trim());
    } else if (file.endsWith('.webmanifest')) {
      references.push(...JSON.parse(source).icons.map(icon => icon.src));
    } else if (file === 'media/music/manifest.json') {
      const collect = value => {
        if (typeof value === 'string' && value.endsWith('.ogg')) references.push(value);
        else if (value && typeof value === 'object') Object.values(value).forEach(collect);
      };
      collect(JSON.parse(source));
    }
    for (const ref of references) {
      const target = localReference(file, ref);
      if (target && !expected.has(target)) throw new Error(`${file}: resource outside public graph: ${target}`);
    }
  }
  if (bytes >= LIMIT) throw new Error(`Public files exceed the site size limit: ${bytes}`);
  return { files: expected.size, bytes };
}
