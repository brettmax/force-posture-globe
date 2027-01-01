// Serves this folder on this computer only, so the globe can be opened in a browser:
//   node serve.mjs [port]      then open http://localhost:8080
// The page loads its code as modules and its data with fetch, and browsers refuse both from a
// file opened by double-click, so it needs a web server. This one has no dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2] ?? process.env.PORT ?? 8080);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) { console.error('The port must be a number from 1 to 65535, for example: node serve.mjs 8081'); process.exit(1); }
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};
// Only the page's own files are served: not the research, the raw downloads or anything hidden.
const SERVED = /^(index\.html|(src|data)\/[\w\-.\/]+)$/;

http.createServer((request, response) => {
  const refuse = (status, text) => { response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }); response.end(text); };
  if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(405, 'Only GET is supported.');
  let name;
  try { name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname); } catch { return refuse(400, 'Bad address.'); }
  name = name.replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(ROOT, name);
  const inside = path.relative(ROOT, file).split(path.sep).join('/');
  if (inside.startsWith('..') || path.isAbsolute(inside) || !SERVED.test(inside)) return refuse(404, 'Not found.');
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) return refuse(404, 'Not found.');
    response.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'content-length': stat.size, 'cache-control': 'no-cache' });
    if (request.method === 'HEAD') return response.end();
    fs.createReadStream(file).on('error', () => response.destroy()).pipe(response);
  });
}).on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Try another: node serve.mjs 8081` : error.message);
  process.exit(1);
}).listen(PORT, '127.0.0.1', () => console.log(`Globe: http://localhost:${PORT}  (Ctrl+C stops it)`));
