const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseConfig, withoutCustomDomains, assertSafeChanges } = require('../../scripts/deploy-safe.cjs');

const config = `name = "subscription-manager-new"
account_id = "account-id"
main = "src/index.js"
[assets]
directory = "./public"
[[routes]]
pattern = "sub.example.test"
zone_id = "zone-id"
custom_domain = true
[[durable_objects.bindings]]
name = "CONFIG_COORDINATOR"
class_name = "ConfigCoordinator"
[triggers]
crons = []
`;

test('parses the explicitly selected worker and custom-domain origins', () => {
  assert.deepEqual(parseConfig(config), {
    name: 'subscription-manager-new', accountId: 'account-id',
    origins: [{ hostname: 'sub.example.test', zone_id: 'zone-id' }]
  });
});

test('removes custom domains before invoking the noninteractive deployment CLI', () => {
  const root = process.platform === 'win32' ? 'C:/workspace/app' : '/workspace/app';
  const output = withoutCustomDomains(config, root);
  assert.doesNotMatch(output, /\[\[routes\]\]/);
  assert.match(output, /\[\[durable_objects\.bindings\]\]/);
  assert.match(output, /crons = \[\]/);
  assert.ok(output.includes(`main = "${root}/src/index.js"`));
  assert.ok(output.includes(`directory = "${root}/public"`));
});

test('keeps account, main and assets on separate lines with Windows CRLF input', () => {
  const root = process.platform === 'win32' ? 'C:/workspace/app' : '/workspace/app';
  const output = withoutCustomDomains(config.replace(/\n/g, '\r\n'), root);
  const lines = output.split(/\r?\n/);
  assert.ok(lines.includes('account_id = "account-id"'));
  assert.ok(lines.includes(`main = "${root}/src/index.js"`));
  assert.ok(lines.includes(`directory = "${root}/public"`));
});

test('refuses DNS conflicts rather than enabling override flags', () => {
  assert.throws(() => assertSafeChanges({ conflicting: [{ hostname: 'sub.example.test' }] }), /DNS.*conflict/i);
});

test('refuses moving a domain from another service', () => {
  assert.throws(() => assertSafeChanges({ updated: [{ hostname: 'sub.example.test', modified: true }] }), /domain.*conflict/i);
});

test('refuses unintended removal of an existing domain', () => {
  assert.throws(() => assertSafeChanges({ deleted: [{ hostname: 'old.example.test' }] }), /remove/i);
});

test('allows a safe addition while retaining an unchanged original domain', () => {
  assert.doesNotThrow(() => assertSafeChanges({ added: [{ hostname: 'sub.example.test' }], updated: [{ hostname: 'old.example.test', modified: false }], conflicting: [] }));
});
