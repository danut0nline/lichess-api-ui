import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { serve, getRequestListener } from '@hono/node-server';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createDb, databaseLabel, migrate } from './db.ts';
import { createSiteApp } from './site.ts';

const config = loadConfig();
console.log(`Database: ${databaseLabel(config.databaseUrl)}`);
const db = createDb(config.databaseUrl);
if (config.migrateOnStart) await migrate(db);

const api = createApp({ db, config });
const port = Number(process.env.PORT ?? 8080);

if (process.argv.includes('--dev')) {
  const httpServer = createServer();
  const apiListener = getRequestListener(api.fetch);
  let vite: ViteDevServer;

  httpServer.on('request', (req, res) => {
    const path = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
    if (path === '/api' || path.startsWith('/api/')) {
      void apiListener(req, res);
      return;
    }

    vite.middlewares(req, res, (err: Error | null | undefined) => {
      if (!err) return;
      vite.ssrFixStacktrace(err);
      res.statusCode = 500;
      res.end(err.stack);
    });
  });

  vite = await createViteServer({
    appType: 'spa',
    server: { middlewareMode: true, hmr: { server: httpServer } },
  });
  httpServer.listen(port, () => console.log(`App listening on http://localhost:${port}`));
  const shutdown = async () => {
    await vite.close();
    httpServer.close();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
} else {
  const distDir = fileURLToPath(new URL('../dist/', import.meta.url));
  const app = await createSiteApp(api, distDir);
  serve({ fetch: app.fetch, port }, info => console.log(`App listening on http://localhost:${info.port}`));
}
