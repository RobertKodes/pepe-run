import { Writable } from 'node:stream';
import { once } from 'node:events';

export async function staticResponse(handler, url, { method = 'GET', headers = {} } = {}) {
  const chunks = [];
  const response = new Writable({ write(chunk, encoding, cb) { chunks.push(chunk); cb(); } });
  const done = once(response, 'finish');
  const outgoing = new Headers();
  response.setHeader = (key, value) => outgoing.set(key, value);
  response.writeHead = (status, values) => {
    response.statusCode = status;
    for (const [key, value] of Object.entries(values)) outgoing.set(key, value);
  };
  await handler({ method, url, headers }, response);
  await done;
  return { status: response.statusCode, headers: outgoing, body: Buffer.concat(chunks) };
}
