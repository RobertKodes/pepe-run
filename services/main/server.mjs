import { createApiServer } from '../api/server.mjs';
import { createStaticHandler } from '../../tools/static-server.mjs';

export async function createServer({ application, publicRoot }) {
  const staticFiles = await createStaticHandler(publicRoot);
  const transport = createApiServer({ api: application.api });
  const [apiRequest] = transport.server.listeners('request');
  transport.server.removeListener('request', apiRequest);
  transport.server.on('request', (req, res) => {
    if (req.url.startsWith('/v1/')) {
      return apiRequest(req, res);
    }
    void staticFiles(req, res).catch(() => res.destroy());
  });
  return transport;
}
