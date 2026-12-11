import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export function startServer() {
  const reports = [];
  const log = [];

  const server = http.createServer((req, res) => {
    log.push(`${req.method} ${req.url}`);
    if (process.env.SERVER_LOG) console.log(`[server] ${req.method} ${req.url}`);

    if (req.method === 'POST' && req.url === '/__report') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        try {
          reports.push(JSON.parse(body));
        } catch {
          reports.push({ raw: body });
        }
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
        res.end();
      });
      return;
    }

    // 模拟远程 mock 服务：回显方法、query 和请求体
    if (req.url.startsWith('/mock-service/')) {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            source: 'mock-service',
            method: req.method,
            query: req.url.split('?')[1] || '',
            body,
            items: [{ id: 1 }, { id: 2 }],
          }),
        );
      });
      return;
    }

    const filePath = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, () => {
      resolve({ port: server.address().port, reports, log, close: () => server.close() });
    });
  });
}
