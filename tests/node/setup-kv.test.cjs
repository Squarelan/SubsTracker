const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../scripts/setup-kv.cjs'), 'utf8');
const namespaces = [
  { id: 'default-id', title: 'SUBSCRIPTIONS_KV' },
  { id: 'preview-id', title: 'SUBSCRIPTIONS_KV_PREVIEW' },
  { id: 'migrated-id', title: 'isolated-migrated-storage' }
];

function runSetup(input, available = namespaces) {
  let content = input;
  const errors = [];
  const fakeFs = { existsSync: () => true, readFileSync: () => content, writeFileSync: (_file, next) => { content = next; } };
  vm.runInNewContext(source, {
    require: name => {
      if (name === 'fs') return fakeFs;
      if (name === 'path') return path;
      if (name === 'child_process') return { execSync: command => {
        assert.equal(command, 'npx wrangler kv namespace list');
        return JSON.stringify(available);
      } };
      throw new Error('Unexpected dependency: ' + name);
    },
    process: { cwd: () => '/project', exit: code => { throw new Error(`exit ${code}: ${errors.join(' ')}`); } },
    console: { log: () => {}, error: (...args) => errors.push(args.join(' ')) }
  });
  return content;
}

function kvId(content) {
  const block = content.match(/\[\[kv_namespaces\]\]([^]*?)(?=\n\[|$)/)?.[1] || '';
  return block.match(/^id\s*=\s*"([^"]+)"/m)?.[1];
}

test('regenerating KV config preserves coordinator migrations and routes', () => {
  const output = runSetup(`name = "subscription-manager-new"
# KV 命名空间配置（自动生成）
[[kv_namespaces]]
binding = "SUBSCRIPTIONS_KV"
id = "default-id"
preview_id = "preview-id"

[[durable_objects.bindings]]
name = "CONFIG_COORDINATOR"
class_name = "ConfigCoordinator"

[[migrations]]
tag = "coordinators-v1"
new_sqlite_classes = ["ConfigCoordinator"]

[[routes]]
pattern = "sub.example.test"
custom_domain = true

[triggers]
crons = []

[vars]
ENVIRONMENT = "production"
`);
  assert.equal(kvId(output), 'default-id');
  assert.match(output, /\[\[durable_objects\.bindings\]\][^]*?class_name = "ConfigCoordinator"/);
  assert.match(output, /\[\[migrations\]\][^]*?new_sqlite_classes = \["ConfigCoordinator"\]/);
  assert.match(output, /\[\[routes\]\][^]*?pattern = "sub\.example\.test"/);
});

test('setup keeps the explicitly configured migrated namespace rather than a global title match', () => {
  const output = runSetup(`name = "subscription-manager-new"
[[kv_namespaces]]
binding = "SUBSCRIPTIONS_KV"
id = "migrated-id"
preview_id = "preview-id"
[triggers]
crons = []
`);
  assert.equal(kvId(output), 'migrated-id');
});

test('a missing explicitly configured namespace fails instead of silently switching storage', () => {
  assert.throws(() => runSetup(`name = "subscription-manager-new"
[[kv_namespaces]]
binding = "SUBSCRIPTIONS_KV"
id = "missing-id"
preview_id = "preview-id"
[triggers]
crons = []
`), /配置.*不存在/);
});
