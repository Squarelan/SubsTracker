import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const server = http.createServer(async (_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(await fs.readFile(path.join(root, 'src/views/retiredPage.html'), 'utf8'));
});
server.listen(0, '127.0.0.1', async () => {
  const info = { url: `http://127.0.0.1:${server.address().port}/`, pid: process.pid };
  await fs.writeFile(path.join(root, '.wrangler/retired-layout-server.json'), JSON.stringify(info), { flag: 'wx' });
  console.log(JSON.stringify(info));
});
process.once('SIGTERM', () => server.close(() => process.exit(0)));
