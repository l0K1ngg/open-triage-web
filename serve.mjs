// Static server for local development. Serves the main site and the peer
// site on two ports (two origins, as the peer protocol requires), with
// CORS enabled on the public agent artifacts so other origins can fetch
// them (spec section 3.3: "CORS enabled for callers").
//
// Usage: node serve.mjs [mainPort] [peerPort]   (defaults 8080 and 8081)
// Then open http://127.0.0.1:8080/ and http://127.0.0.1:8081/
// The server binds 0.0.0.0 (not loopback-only) so the site is also reachable
// under the machine's other loopback names (e.g. htch-runtime): the sandboxed
// headless Chromium used by tests/chrome.test.mjs runs in a network namespace
// with no loopback, so it reaches the site through the sandbox proxy under
// that hostname. It is still a local development server: do not expose it.
import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '..');
const mainPort = Number(process.argv[2] || 8080);
const peerPort = Number(process.argv[3] || 8081);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png'
};

// Public agent artifacts: any origin may fetch them (spec section 3.3).
const PUBLIC = [/agent-manifest\.json$/, /\.network\.json$/, /links\.json$/];

function serve(baseDir, port) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let path = normalize(join(baseDir, decodeURIComponent(url.pathname)));
    if (!path.startsWith(baseDir + sep) && path !== baseDir) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    if (existsSync(path) && statSync(path).isDirectory()) path = join(path, 'index.html');
    if (!existsSync(path)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found: ' + url.pathname);
      return;
    }
    const isPublic = PUBLIC.some((re) => re.test(path));
    const headers = { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream' };
    if (isPublic) headers['Access-Control-Allow-Origin'] = '*';
    res.writeHead(200, headers);
    createReadStream(path).pipe(res);
  });
  server.listen(port, '0.0.0.0', () => {
    console.log('Serving ' + baseDir + ' at http://127.0.0.1:' + port + '/');
  });
  return server;
}

serve(join(root), mainPort);
serve(join(root, 'peer'), peerPort);
