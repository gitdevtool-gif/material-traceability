/**
 * Serves the built React app (2026-12-01).
 *
 * index.html was cached for 7 days. After a deploy, a browser kept its old
 * index.html, which asks for the previous main.<hash>.js. That file is gone,
 * so the catch-all answered with index.html, the browser could not run HTML as
 * a script, and the app showed a blank white page.
 * - index.html is never cached (always revalidated).
 * - Hashed files under /static are cached for a long time; their names
 *   change on every build.
 * - A missing /static/*.js (an old build's file) gets a script that reloads
 *   the page once, which fetches the new index.html. Other missing static
 *   files get a 404 instead of the HTML page.
 */
const path = require('path');
const express = require('express');

// At most one reload per 30 s, so a real problem can't loop forever.
const RELOAD_ONCE_JS =
  "try{var k='mtsStaleReload',t=+sessionStorage.getItem(k)||0;if(Date.now()-t>30000){sessionStorage.setItem(k,Date.now());location.reload();}}catch(e){}";

function noCache(res) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
}

function mountSpa(app, publicDir) {
  app.use(express.static(publicDir, {
    etag: true,
    setHeaders(res, filePath) {
      if (path.basename(filePath) === 'index.html') noCache(res);
      else if (filePath.includes(`${path.sep}static${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      else res.setHeader('Cache-Control', 'public, max-age=3600');
    },
  }));
  app.get('/static/*', (req, res) => {
    noCache(res);
    if (req.path.endsWith('.js')) return res.type('application/javascript').send(RELOAD_ONCE_JS);
    return res.status(404).end();
  });
  app.get('*', (_req, res) => {
    noCache(res);
    res.sendFile(path.join(publicDir, 'index.html'));
  });
}

module.exports = { mountSpa };
