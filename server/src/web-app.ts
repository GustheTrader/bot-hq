import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The built web app. Vite's files, directly under /assets, have a hash of their contents in the name, so a
 * browser may keep them for good. Those in its folders (icons, apps) come from web/public under a fixed name, and may not.
 * A file that is missing is a real 404 that nobody may keep: a tab opened before a deploy can ask for a page file of the
 * old build, and answering with the app's HTML (as for any other path) would be stored under that name by the CDN.
 */
export function serveWebApp(app: Hono, webDist: string) {
  const root = path.relative(process.cwd(), webDist);
  app.use('/assets/*', async (c, next) => {
    await next();
    if (c.res.status >= 400) c.header('Cache-Control', 'no-store');
    else if (/^\/assets\/[^/]+-[\w-]{8}\.\w+$/.test(c.req.path)) c.header('Cache-Control', 'public, max-age=31536000, immutable');
  }, serveStatic({ root }), async (c) => c.text('Not found', 404));
  app.use('/*', serveStatic({ root }));
  app.get('*', (c) => c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}
