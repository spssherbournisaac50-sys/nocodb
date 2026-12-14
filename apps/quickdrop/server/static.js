import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// Browser builds of third-party libraries, served straight from node_modules.
const VENDOR = {
  '/vendor/qrcode.mjs': path.join(path.dirname(require.resolve('qrcode-generator')), 'qrcode.mjs'),
  '/vendor/jsQR.js': require.resolve('jsqr'),
};

// Client-side routes that render the single-page app.
const APP_ROUTES = [
  /^\/$/,
  /^\/receive\/?$/,
  /^\/account\/?$/,
  /^\/chat\/?$/,
  /^\/privacy\/?$/,
  /^\/terms\/?$/,
  /^\/r\/[A-Za-z0-9_-]{22}\/?$/,
  /^\/c\/[A-Za-z0-9_-]{22}\/?$/,
];

// Transfer and chat links are private: keep them out of search engines.
const PRIVATE_ROUTES = [/^\/r\//, /^\/c\//];

// Images, icons and pinned third-party libraries rarely change: let phones
// cache them for a day. App code stays "no-cache" (revalidated with ETags) so
// updates show up immediately.
const LONG_CACHE = [/^\/icons\//, /^\/vendor\//, /^\/og-image\.png$/, /^\/icon\.svg$/];

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|manifest\+json|xml)|image\/svg\+xml)/;
const compressedCache = new Map();

function pickEncoding(req) {
  const accepted = String(req.headers['accept-encoding'] || '');
  if (/\bbr\b/.test(accepted)) return 'br';
  if (/\bgzip\b/.test(accepted)) return 'gzip';
  return null;
}

function compress(body, encoding) {
  return encoding === 'br'
    ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } })
    : zlib.gzipSync(body, { level: 6 });
}

export function createStaticHandler(publicDir, { appName, originFor, bootConfig }) {
  const root = path.resolve(publicDir);

  async function serveFile(res, file, req, { transform, status = 200, pathname = '' } = {}) {
    let stat;
    try {
      stat = await fs.stat(file);
      if (!stat.isFile()) return false;
    } catch {
      return false;
    }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const encoding = COMPRESSIBLE.test(type) ? pickEncoding(req) : null;
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${encoding ? `-${encoding}` : ''}"`;
    const headers = {
      'Content-Type': type,
      'Cache-Control': LONG_CACHE.some((re) => re.test(pathname)) ? 'public, max-age=86400' : 'no-cache',
      ETag: etag,
    };
    if (COMPRESSIBLE.test(type)) headers.Vary = 'Accept-Encoding';
    if (!transform && status === 200 && req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }

    let body;
    if (transform) {
      body = Buffer.from(transform((await fs.readFile(file)).toString('utf8')));
      delete headers.ETag;
      if (encoding && body.length > 1024) {
        body = compress(body, encoding);
        headers['Content-Encoding'] = encoding;
      }
    } else if (encoding && stat.size > 1024) {
      const key = `${file}:${stat.mtimeMs}:${stat.size}:${encoding}`;
      body = compressedCache.get(key);
      if (!body) {
        body = compress(await fs.readFile(file), encoding);
        compressedCache.set(key, body);
      }
      headers['Content-Encoding'] = encoding;
    } else {
      body = await fs.readFile(file);
    }
    headers['Content-Length'] = body.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const render = (req, pathname) => (text) => {
    const origin = originFor(req);
    const isPrivate = PRIVATE_ROUTES.some((re) => re.test(pathname));
    const canonical = `${origin}${isPrivate ? '/' : pathname.replace(/\/+$/, '') || '/'}`;
    // Settings the page needs before it can draw anything, inlined so the
    // first screen doesn't wait for an extra round trip. "<" is escaped so the
    // JSON can never close the script tag.
    const boot = bootConfig ? JSON.stringify(bootConfig(req)).replace(/</g, '\\u003c') : '';
    return text
      .replaceAll('%APP_NAME%', escape(appName))
      .replaceAll('%ORIGIN%', escape(origin))
      .replaceAll('%CANONICAL%', escape(canonical))
      .replace('%BOOT_CONFIG%', boot);
  };

  return async function handleStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    if (APP_ROUTES.some((re) => re.test(pathname))) {
      if (PRIVATE_ROUTES.some((re) => re.test(pathname))) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      return serveFile(res, path.join(root, 'index.html'), req, { transform: render(req, pathname), pathname });
    }
    if (VENDOR[pathname]) return serveFile(res, VENDOR[pathname], req, { pathname });
    if (pathname === '/manifest.webmanifest') {
      return serveFile(res, path.join(root, 'manifest.webmanifest'), req, { transform: render(req, pathname), pathname });
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    const file = path.join(root, path.normalize(decoded));
    if (!file.startsWith(root + path.sep) || path.basename(file).startsWith('.')) return false;
    if (['index.html', '404.html'].includes(path.basename(file))) return false;
    return serveFile(res, file, req, { pathname });
  };
}

// A friendly "page not found" for browsers.
export function createNotFoundHandler(publicDir, appName) {
  const file = path.join(path.resolve(publicDir), '404.html');
  return async function notFound(req, res) {
    const wantsHtml = String(req.headers.accept || '').includes('text/html');
    if (req.method === 'GET' && wantsHtml) {
      try {
        const html = (await fs.readFile(file, 'utf8')).replaceAll('%APP_NAME%', appName.replace(/[&<>"']/g, ''));
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
        return;
      } catch {
        // fall through to plain text
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  };
}
