// Locally, serve each page the way Vercel does in production.
//
// vercel.json routes marketing addresses (/how-it-works, /blog/…) to their
// static pages and every other address to the React app (app.html). Vite's
// own fallback only knows index.html — the marketing home page — so without
// this, /login, /command or /facility/… would open the home page in
// `npm run dev`. This reads the same vercel.json, so a route added there
// works locally too.
import fs from 'node:fs';
import path from 'node:path';

const STATIC_DESTINATION = /^\/[^:$]*$/; // a file on this site, no captured params

// vercel.json rewrites that point at a file on this site, as matchers. API
// proxies and other outside destinations are left to Vite's proxy.
export function loadRewrites(file) {
  const { rewrites = [] } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return rewrites
    .filter(r => STATIC_DESTINATION.test(r.destination) && !r.source.includes(':'))
    .map(r => ({
      destination: r.destination,
      // Plain sources match exactly; the catch-all is a regular expression.
      matches: r.source.includes('(')
        ? (re => p => re.test(p))(new RegExp(`^${r.source}$`))
        : p => p === r.source,
    }));
}

// Where a page address goes, or null to leave it to Vite. First match wins,
// as on Vercel.
export function rewriteFor(pathname, rules) {
  return rules.find(r => r.matches(pathname))?.destination ?? null;
}

function middleware(rules, fileRoots) {
  const isFile = p => fileRoots.some(root => {
    try { return fs.statSync(path.join(root, p)).isFile(); } catch { return false; }
  });
  return (req, _res, next) => {
    // Only page loads; scripts, modules and Vite's own requests pass through.
    if (!['GET', 'HEAD'].includes(req.method) || !String(req.headers.accept || '').includes('text/html')) return next();
    const [pathname, query] = req.url.split(/\?(.*)/s);
    // Like Vercel, a real file wins over a rewrite.
    if (pathname.startsWith('/@') || isFile(decodeURIComponent(pathname))) return next();
    const to = rewriteFor(pathname, rules);
    if (to) req.url = query ? `${to}?${query}` : to;
    next();
  };
}

export function vercelRewrites(file = 'vercel.json') {
  return {
    name: 'dm-vercel-rewrites',
    configureServer(server) {
      const rules = loadRewrites(path.resolve(server.config.root, file));
      server.middlewares.use(middleware(rules, [server.config.publicDir, server.config.root]));
    },
    configurePreviewServer(server) {
      const rules = loadRewrites(path.resolve(server.config.root, file));
      server.middlewares.use(middleware(rules, [path.resolve(server.config.root, server.config.build.outDir)]));
    },
  };
}
