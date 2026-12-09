#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function buildRetiredWorker(html) {
  return `export default { fetch() { return new Response(${JSON.stringify(html)}, { status: 410, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } }); } };`;
}
function assertRetiredTarget(settings, schedules) {
  if (!Array.isArray(settings?.bindings) || !Array.isArray(schedules?.schedules)) throw new Error('Retired worker metadata is incomplete');
  if (settings.bindings.length) throw new Error('Refusing to replace a worker with bindings');
  if (schedules.schedules.length) throw new Error('Refusing to replace a worker with an active schedule');
}
async function main() {
  if (process.argv.length > 2) throw new Error('Retired deploy does not accept target override arguments');
  const root = path.resolve(__dirname, '..');
  const config = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
  const configuredAccount = config.match(/^account_id\s*=\s*"([a-f0-9]{32})"/mi)?.[1];
  const account = process.env.CLOUDFLARE_ACCOUNT_ID || configuredAccount;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token || !account || account !== configuredAccount) throw new Error('A matching account ID and CLOUDFLARE_API_TOKEN are required');
  const name = 'subscription-manager';
  const endpoint = `/accounts/${account}/workers/scripts/${name}`;
  const headers = { Authorization: `Bearer ${token}` };
  async function request(url, options = {}) {
    const response = await fetch('https://api.cloudflare.com/client/v4' + url, {
      ...options, headers: { ...headers, ...options.headers }, signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) { await response.arrayBuffer(); throw new Error(`Cloudflare ${response.status}: retired-page operation failed`); }
    return response;
  }
  async function json(url, options) {
    const body = await (await request(url, options)).json();
    if (!body.success) throw new Error('Cloudflare rejected retired-page operation');
    return body.result;
  }
  const settings = await json(endpoint + '/settings');
  const schedules = await json(endpoint + '/schedules');
  assertRetiredTarget(settings, schedules);
  const previous = await request(endpoint);
  const folder = path.join(root, '.wrangler', 'retired-backups', new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomUUID());
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'worker.json'), JSON.stringify({
    name, settings, schedules, contentType: previous.headers.get('content-type'), sourceBase64: Buffer.from(await previous.arrayBuffer()).toString('base64')
  }, null, 2), { flag: 'wx' });
  const html = fs.readFileSync(path.join(root, 'src/views/retiredPage.html'), 'utf8');
  assertRetiredTarget(await json(endpoint + '/settings'), await json(endpoint + '/schedules'));
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify({ main_module: 'retired.js', compatibility_date: settings.compatibility_date || '2024-01-01', bindings: [] })], { type: 'application/json' }), 'metadata.json');
  form.set('retired.js', new Blob([buildRetiredWorker(html)], { type: 'application/javascript+module' }), 'retired.js');
  await json(endpoint, { method: 'PUT', body: form });
  assertRetiredTarget(await json(endpoint + '/settings'), await json(endpoint + '/schedules'));
  const { subdomain } = await json(`/accounts/${account}/workers/subdomain`);
  const url = `https://${name}.${subdomain}.workers.dev`;
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
  const body = await response.text();
  if (response.status !== 410 || !body.includes('我们搬到新地址啦')) throw new Error('Retired-page HTTP verification failed');
  console.log(JSON.stringify({ worker: name, url, status: response.status, bindings: 0, schedules: [], backup: folder, newWorkerChanged: false }));
}
module.exports = { buildRetiredWorker, assertRetiredTarget };
if (require.main === module) main().catch(error => { console.error('[deploy:retired]', error.message); process.exitCode = 1; });
