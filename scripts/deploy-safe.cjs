#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const routeBlocks = () => /^\s*\[\[routes\]\]\s*\r?\n([\s\S]*?)(?=^\s*\[|(?![\s\S]))/gm;
function stringField(content, key) {
  const value = content.match(new RegExp(`^\\s*${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')`, 'm'))?.[1];
  if (!value) return undefined;
  return value.startsWith('"') ? JSON.parse(value) : value.slice(1, -1);
}
function parseConfig(content) {
  const top = content.split(/^\s*\[/m)[0];
  if (/^\s*routes\s*=/m.test(top)) throw new Error('Use [[routes]] for safe custom-domain deployment');
  const origins = [];
  for (const [, block] of content.matchAll(routeBlocks())) {
    if (!/^\s*custom_domain\s*=\s*true\s*(?:#.*)?$/m.test(block)) continue;
    const hostname = stringField(block, 'pattern');
    if (!hostname || !/^[a-z0-9.-]+$/i.test(hostname)) throw new Error('Invalid custom-domain hostname');
    const zone_id = stringField(block, 'zone_id'), zone_name = stringField(block, 'zone_name');
    origins.push({ hostname, ...(zone_id ? { zone_id } : {}), ...(zone_name ? { zone_name } : {}) });
  }
  return { name: stringField(top, 'name'), accountId: stringField(top, 'account_id'), origins };
}
function withoutCustomDomains(content, root) {
  content = content.replace(/\r\n?/g, '\n');
  const main = stringField(content.split(/^\s*\[/m)[0], 'main');
  let result = content.replace(routeBlocks(), (whole, block) => /^\s*custom_domain\s*=\s*true\s*(?:#.*)?$/m.test(block) ? '\n' : whole);
  if (main) result = result.replace(/^\s*main\s*=.*$/m, 'main = ' + JSON.stringify(path.resolve(root, main).replace(/\\/g, '/')));
  result = result.replace(/(^\s*\[assets\]\s*\r?\n)([\s\S]*?)(?=^\s*\[|(?![\s\S]))/gm, (whole, header, block) => {
    const directory = stringField(block, 'directory');
    return directory ? header + block.replace(/^\s*directory\s*=.*$/m, 'directory = ' + JSON.stringify(path.resolve(root, directory).replace(/\\/g, '/'))) : whole;
  });
  return result;
}
function assertSafeChanges(changes) {
  if (changes.conflicting?.length) throw new Error('DNS conflict: ' + changes.conflicting.map(d => d.hostname).join(', '));
  if (changes.updated?.some(d => d.modified)) throw new Error('Custom-domain conflict: an existing origin would be changed');
  if (changes.deleted?.length || changes.removed?.length) throw new Error('Refusing to remove an existing custom domain');
  if (!Array.isArray(changes.updated) || !Array.isArray(changes.conflicting)) throw new Error('Invalid custom-domain change set');
}
async function main() {
  if (process.argv.length > 2) throw new Error('Safe deploy uses the explicitly configured root Worker; no override arguments are allowed');
  const root = path.resolve(__dirname, '..');
  const content = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
  const config = parseConfig(content);
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || config.accountId;
  if (!token || !accountId || !/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('CLOUDFLARE_API_TOKEN and a valid account ID are required');
  if (config.accountId && config.accountId !== accountId) throw new Error('Account ID does not match the configured Worker');
  if (!config.name || !/^[a-z0-9][a-z0-9_-]*$/i.test(config.name)) throw new Error('Invalid configured Worker name');
  const workerUrl = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(config.name)}`;
  async function api(endpoint, method, body) {
    const response = await fetch('https://api.cloudflare.com/client/v4' + endpoint, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000)
    });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(`Cloudflare ${response.status}: ${data.errors?.map(e => String(e.message).replaceAll(token, '[REDACTED]')).join('; ') || 'request failed'}`);
    return data.result;
  }
  async function preflight() {
    if (!config.origins.length) return;
    const changes = await api(workerUrl + '/domains/changeset?replace_state=true', 'POST', config.origins);
    assertSafeChanges(changes);
  }
  await preflight();
  // Wrangler forces DNS overrides in noninteractive mode. Upload code without
  // custom-domain declarations, then publish domains through the guarded API.
  const tempDir = path.join(root, '.wrangler');
  fs.mkdirSync(tempDir, { recursive: true });
  const temp = path.join(tempDir, `deploy-safe-${crypto.randomUUID()}.toml`);
  fs.writeFileSync(temp, withoutCustomDomains(content, root), { flag: 'wx' });
  try {
    const cli = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const result = spawnSync(process.execPath, [cli, 'deploy', '--config', temp], {
      cwd: root, stdio: 'inherit', env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_SEND_METRICS: 'false' }
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Worker code deployment failed');
  } finally {
    fs.unlinkSync(temp);
  }
  await preflight();
  if (config.origins.length) {
    await api(workerUrl + '/domains/records', 'PUT', {
      override_scope: true, override_existing_origin: false, override_existing_dns_record: false,
      origins: config.origins
    });
    console.log('[deploy:safe] Custom domains configured without DNS overrides:', config.origins.map(d => d.hostname).join(', '));
  }
}
module.exports = { parseConfig, withoutCustomDomains, assertSafeChanges };
if (require.main === module) main().catch(error => { console.error('[deploy:safe]', error.message); process.exitCode = 1; });
