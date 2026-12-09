import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function renderAdminLayoutFixture() {
  const admin = await fs.readFile(path.join(root, 'src/views/adminPage.html'), 'utf8');
  const theme = await fs.readFile(path.join(root, 'src/views/theme-resources.html'), 'utf8');
  const start = admin.indexOf("'<div class=\"action-buttons-wrapper\">'");
  const end = admin.indexOf("'</div>' +", start) + "'</div>'".length;
  if (start < 0 || end <= start) throw new Error('Action template not found');
  const actions = new Function('safeId', 'subscription', 'return ' + admin.slice(start, end))('layout-fixture', { isActive: true });
  const status = admin.match(/statusHtml = ('<span[^\n]*即将到期<\/span>');/)?.[1];
  if (!status) throw new Error('Expiry badge template not found');
  const badge = new Function('return ' + status)();
  const links = [...admin.matchAll(/<link\b[^>]*>/g)].map(match => match[0]).join('\n');
  const styles = [...(theme + admin).matchAll(/<style\b[^>]*>[\s\S]*?<\/style>/g)].map(match => match[0]).join('\n');
  return `<!doctype html><html lang="zh-CN" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>操作按钮排版预览</title>${links}${styles}</head>
<body style="margin:16px;background:#1f2937;color:#f9fafb"><h1 style="font-size:18px;margin-bottom:16px">操作按钮排版预览</h1><div class="table-container"><table class="responsive-table" style="min-width:0;width:min(344px,100%)"><thead><tr><th class="px-4 py-3">状态</th><th class="px-4 py-3">操作</th></tr></thead><tbody><tr><td data-label="状态" class="px-4 py-3" style="min-width:88px"><div class="td-content-wrapper">${badge}</div></td><td data-label="操作" class="px-4 py-3">${actions}</td></tr></tbody></table></div></body></html>`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const metadata = path.join(root, '.wrangler/admin-layout-server.json');
  const server = http.createServer(async (request, response) => {
    if (request.url !== '/') { response.writeHead(404); response.end(); return; }
    try {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(await renderAdminLayoutFixture());
    } catch (error) {
      response.writeHead(500); response.end(error.message);
    }
  });
  server.listen(0, '127.0.0.1', async () => {
    const address = server.address();
    const info = { url: `http://127.0.0.1:${address.port}/`, pid: process.pid };
    await fs.writeFile(metadata, JSON.stringify(info), { flag: 'wx' });
    console.log(JSON.stringify(info));
  });
  process.once('SIGTERM', () => server.close(() => process.exit(0)));
}
