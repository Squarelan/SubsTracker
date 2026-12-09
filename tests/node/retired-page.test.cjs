const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildRetiredWorker, assertRetiredTarget } = require('../../scripts/deploy-retired.cjs');

function createWorker(html) {
  return new Function('Response', buildRetiredWorker(html).replace(/^export default\s+/, 'return '))(Response);
}

test('the retired response keeps HTTP 410 and a noncached HTML body for every path', async () => {
  const html = '<main><h1>页面已迁移</h1><a href="https://sub.sqdevs.de">前往新版</a></main>';
  const worker = createWorker(html);
  for (const url of ['https://old.example.test/', 'https://old.example.test/api/subscriptions']) {
    const response = await worker.fetch(new Request(url));
    assert.equal(response.status, 410);
    assert.match(response.headers.get('Content-Type'), /text\/html/);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(await response.text(), html);
  }
});

test('HTML quoting cannot escape the generated worker source', async () => {
  const html = '<main>"quotes", \'apostrophes\', \\backslashes\\ and 中文</main>';
  const response = await createWorker(html).fetch(new Request('https://old.example.test/'));
  assert.equal(await response.text(), html);
});

test('a data-free worker with no schedule is allowed', () => {
  assert.doesNotThrow(() => assertRetiredTarget({ bindings: [] }, { schedules: [] }));
});

test('deployment refuses a worker that still has data or secret bindings', () => {
  assert.throws(() => assertRetiredTarget({ bindings: [{ type: 'kv_namespace' }] }, { schedules: [] }), /bindings/i);
  assert.throws(() => assertRetiredTarget({ bindings: [{ type: 'secret_text' }] }, { schedules: [] }), /bindings/i);
});

test('deployment refuses an active schedule', () => {
  assert.throws(() => assertRetiredTarget({ bindings: [] }, { schedules: [{ cron: '0 * * * *' }] }), /schedule/i);
});

test('missing metadata does not pass the deployment guard', () => {
  assert.throws(() => assertRetiredTarget({}, { schedules: [] }), /metadata/i);
  assert.throws(() => assertRetiredTarget({ bindings: [] }, {}), /metadata/i);
});
