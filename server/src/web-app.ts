import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The built web app. Files under /assets have a hash of their contents in the name, so a browser may keep them for good.
 * One that is missing is a real 404 that nobody may keep: a tab opened before a deploy can ask for a page file of the
 * old build, and answering with the app's HTML (as for any other path) would be stored under that name by the CDN.
 */
export function serveWebApp(app: Hono, webDist: string) {
  const root = path.relative(process.cwd(), webDist);
  app.use('/assets/*', async (c, next) => {
    await next();
    c.header('Cache-Control', c.res.status === 200 || c.res.status === 206 ? 'public, max-age=31536000, immutable' : 'no-store');
  }, serveStatic({ root }), async (c) => c.text('Not found', 404));
  app.use('/*', serveStatic({ root }));
  app.get('*', (c) => c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}
