import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { cli, ROOT } from './common.mjs';
import { checkGraph, descriptor, publicInputs, publicOutputs, regularFile } from './site-graph.mjs';
import { parseDeploymentConfig } from '../web/js/chain/contract.mjs';

function publicDeployment(source, enabled) {
  const { schema, chainId, token, roles, deployed } = JSON.parse(source);
  const result = {
    schema, chainId, token: { address: token.address },
    roles: {
      admissionAuthority: enabled ? roles.admissionAuthority : null,
      scoreAuthority: enabled ? roles.scoreAuthority : null,
      replayVerifier: enabled ? roles.replayVerifier : null,
    },
    deployed: { RunArcade: enabled ? deployed.RunArcade : null, RunVerifier: enabled ? deployed.RunVerifier : null },
  };
  if (enabled) parseDeploymentConfig(result);
  return JSON.stringify(result, null, 2) + '\n';
}

cli(async () => {
  const { values } = parseArgs({ options: {
    origin: { type: 'string' }, 'deployment-file': { type: 'string' },
  } });
  if (values['deployment-file'] && !values.origin) throw new Error('A deployment file requires the site HTTPS origin');
  let origin = null;
  if (values.origin) {
    const url = new URL(values.origin);
    if (url.protocol !== 'https:' || url.origin !== values.origin) throw new Error('Use an HTTPS origin without a trailing slash');
    origin = url.origin;
  }
  await checkGraph(ROOT);
  const deployment = values['deployment-file'] ? await readFile(values['deployment-file']) : await regularFile(ROOT, descriptor);
  // Addresses are published as soon as the descriptor records a deployment (server/deploy.mjs writes it).
  const publicDescriptor = publicDeployment(deployment, !!JSON.parse(deployment).deployed?.RunArcade);
  const scratch = join(ROOT, 'test/scratch');
  await mkdir(scratch, { recursive: true });
  const staging = await mkdtemp(join(scratch, 'site-build-'));
  try {
    const manifest = new Map();
    async function publish(file, contents) {
      const target = join(staging, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
      manifest.set(file, createHash('sha256').update(contents).digest('hex'));
    }
    for (const file of publicInputs) {
      const contents = await regularFile(ROOT, file);
      if (file === 'web/index.html') {
        const html = origin
          ? contents.toString().replace('name="peperun-api" content=""', `name="peperun-api" content="${origin}"`)
            .replace("connect-src 'self';", `connect-src 'self' wss://${new URL(origin).host};`)
          : contents.toString();
        await publish(file, html);
        const rootHTML = html
          .replaceAll(/((?:src|href|content)=")\.\.\/(media|deployments)\//g, '$1$2/')
          .replaceAll(/((?:src|href)=")(css|js)\//g, '$1web/$2/');
        await publish('index.html', rootHTML);
      } else {
        await publish(file, file === descriptor ? publicDescriptor : contents);
      }
    }
    const graph = await checkGraph(staging, { built: true });
    const sums = publicOutputs.map(file => `${manifest.get(file)}  ${file}\n`).join('');
    await writeFile(join(staging, 'SHA256SUMS'), sums);
    await rm(join(ROOT, 'dist'), { recursive: true, force: true });
    await rename(staging, join(ROOT, 'dist'));
    console.log(`PASS site: ${graph.files} public files, ${graph.bytes + Buffer.byteLength(sums)} bytes`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
});
