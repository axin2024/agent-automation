'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.AUTOMATION_TEST_PLAYWRIGHT || 'playwright');

async function main() {
  const [, , origin, output] = process.argv;
  const token = process.env.AUTOMATION_SMOKE_TOKEN;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(token && output);
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const api = async (path, data) => {
      const options = { headers: { Authorization: 'Bearer ' + token } };
      const url = origin + '/api/' + path;
      const response = data === undefined ? await page.request.get(url, options) : await page.request.post(url, { ...options, data });
      assert.equal(response.status(), 200);
      return response.json();
    };
    const original = await api('flows/customer-care/versions/1');
    const template = await api('flows/customer-care/templates/1');
    const receiptBefore = await api('inbox');
    const login = async () => {
      await page.locator('#token').fill(token);
      await page.getByRole('button', { name: '连接', exact: true }).click();
      await page.locator('#who').filter({ hasText: 'fixture-admin' }).waitFor();
    };
    await page.goto(origin);
    await login();
    await page.locator('#template-import summary').click();
    await page.locator('#template-file').setInputFiles({
      name: 'workflow-template.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(template)),
    });
    for (const [alias, local] of Object.entries(original.bindings)) {
      await page.locator('#template-connections select[name="' + alias + '"]').selectOption(local);
    }
    await page.locator('#template-rebind button').click();
    assert.deepEqual(JSON.parse(await page.locator('#event').inputValue()), template.fixtures[0]);
    assert.deepEqual(JSON.parse(await page.locator('#definition').inputValue()), template.definition);
    await page.locator('#flow').fill('portable-copy');
    await page.locator('#save').click();
    await page.getByRole('status').filter({ hasText: '已保存修订' }).waitFor();
    const copy = await api('flows/portable-copy/versions/1');
    const flows = await api('flows');
    assert.equal(copy.digest, original.digest);
    assert.equal(flows.find((item) => item.flow === 'portable-copy').active, null);
    assert.equal(flows.find((item) => item.flow === 'customer-care').active, 1);
    const design = [];
    for (const width of [1440,390]) design.push(await testDesign(browser, origin, token, api, output, width));
    const review = await testReview(page, api, login, template.fixtures[0], output);
    assert.deepEqual(await api('inbox'), receiptBefore);
    assert.deepEqual(errors, []);
    fs.writeFileSync(output, JSON.stringify({
      browser: browser.version(), graph_digest: copy.digest, scoped_bindings: Object.keys(copy.bindings),
      fixture_loaded: true, imported_revision: copy.revision, imported_active: null, source_active: 1,
      extra_deliveries: 0, design, review_batch: review,
    }, null, 2) + '\n');
  } finally {
    await browser.close();
  }
}

async function press(page, target, key = 'Enter') {
  await target.waitFor();
  for (let step = 0; step < 110; step++) {
    if (await target.evaluate(node => node === document.activeElement)) {
      await page.keyboard.press(key);
      return;
    }
    await page.keyboard.press('Tab');
  }
  assert.fail('Keyboard did not reach ' + await target.innerText());
}

async function testDesign(browser, origin, token, api, output, width) {
  const page = await browser.newPage({viewport: {width, height: 920}});
  try {
    const name = 'design-test-' + width;
    await page.goto(origin);
    await page.locator('#token').fill(token);
    await press(page, page.getByRole('button', {name:'连接', exact:true}));
    await page.locator('#who').getByText(/fixture-admin/).waitFor();
    await page.locator('#flow').fill(name);
    await press(page, page.locator('#sample'));
    const graphCard = page.locator('.graph-card');
    await press(page, graphCard.getByText('节点列表', {exact:true}));
    await press(page, page.locator('#node-list').getByRole('button', {name:'start · start', exact:true}));
    const next = page.locator('#node-ports input[data-group=edge][data-port=next]');
    assert.equal(await next.inputValue(), 'classify');
    await next.fill('absent-node');
    const apply = page.getByRole('button', {name:'应用到画布', exact:true});
    await press(page, apply);
    const rejected = page.waitForResponse(response => response.url().endsWith('/api/graph/validate'));
    await press(page, page.locator('#validate'));
    const failure = await rejected;
    assert.equal(failure.status(), 422);
    assert.deepEqual((await failure.json()).diagnostic, {node:'start',group:'edge',port:'next'});
    await press(page, page.getByRole('button', {name:'定位 start · next',exact:true}));
    assert.equal(await next.evaluate(node => node === document.activeElement),true);
    await graphCard.locator('#graph-diagnostic').screenshot({path:path.join(path.dirname(output), `workflow-diagnostic-${width}.png`)});
    await next.fill('classify');
    await press(page, apply);
    await press(page, page.locator('#validate'));
    await page.getByRole('status').filter({hasText:'节点契约通过'}).waitFor();
    await page.locator('#flow-publish-scope').getByText('发布范围 · 租户 deployment · 环境 test', {exact:true}).waitFor();
    await press(page, page.locator('#publish'));
    await page.locator('#message').getByText(/已保存修订 1/).waitFor();

    await press(page, page.locator('#node-list').getByRole('button', {name:'draft · draft', exact:true}));
    const options = JSON.parse(await page.locator('#node-options').inputValue());
    await page.locator('#node-options').fill(JSON.stringify({...options,max_tokens:240}));
    await press(page, apply);
    await press(page, page.locator('#save'));
    await page.locator('#message').getByText(/已保存修订 2/).waitFor();
    assert.equal(await page.locator('#active').inputValue(), '1');
    assert.equal(await page.locator('#compare-base').inputValue(), '1');
    await press(page, page.locator('#compare-flow'));
    const changes = page.locator('#flow-changes');
    await changes.waitFor();
    assert.equal(await changes.evaluate(node => node === document.activeElement),true);
    await changes.getByText(`deployment / test · ${name} · 修订 1 → 2`, {exact:true}).waitFor();
    assert.equal(await changes.locator('details').count(),1);
    await press(page, changes.getByText('节点 draft · 变更', {exact:true}));
    const sides = await changes.locator('pre').allTextContents();
    assert.deepEqual(sides.map(value => JSON.parse(value).options.max_tokens),[220,240]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await changes.screenshot({path:path.join(path.dirname(output), `workflow-diff-${width}.png`)});
    await press(page, page.locator('#activate'));
    await page.locator('#message').getByText('活动修订已切换到 2', {exact:true}).waitFor();
    const revisions = await Promise.all([api('flows'), api(`flows/${name}/versions/2`)]);
    assert.equal(revisions[0].find(item => item.flow === name).active,2);
    assert.equal(revisions[1].graph.nodes.draft.options.max_tokens,240);
    return {width, node:'start', port:'next', before:1, after:2, changed_node:'draft', environment:'test', active:2};
  } finally {
    await page.context().close();
  }
}

async function testReview(page, api, login, event, output) {
  const trigger = (suffix) => api('flows/customer-care/events', {
    source: 'browser-batch', event: { ...event, message: '<review-' + suffix + '@example.test>' },
  });
  const first = await trigger('first');
  const stale = await trigger('stale');
  for (const run of [first, stale]) {
    let current;
    for (let attempt = 0; attempt < 50; attempt++) {
      current = await api('runs/' + run.id);
      if (current.state === 'waiting-review') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(current.state, 'waiting-review');
  }
  await page.locator('#runs-tab').click();
  await page.locator('#approval-list button').filter({ hasText: first.id }).click();
  await page.locator('#feedback-node').selectOption('classify');
  const history = await page.locator('#feedback-attempt').inputValue();
  await page.locator('#feedback-label').selectOption('extraction-correct');
  await page.locator('#feedback-basis').fill('订单号已与执行记录核对。');
  await page.locator('#run-feedback button').click();
  await page.locator('#feedback-records li').filter({ hasText: 'classify · 字段提取正确 · fixture-admin' }).waitFor();
  const quality = [];
  const sources = [];
  const original = await api('runs/' + first.id);
  const lookup = original.history.find(item => item.node === 'lookup');
  const generation = original.history.find(item => item.node === 'draft');
  const draft = original.outputs.draft.draft;
  assert.deepEqual(lookup.detail.source, { provider: 'local-orders', connection: 'orders-demo', revision: 1 });
  assert.deepEqual(generation.detail.source, { provider: 'local-rules', connection: 'draft-demo', revision: 1 });
  assert.equal(Object.hasOwn(generation.detail, 'body'), false);
  for (const width of [1260, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const evidenceLine = page.locator(`#timeline [data-history="${lookup.id}"]`);
    await evidenceLine.getByText(/提供方 · 本地订单库/).waitFor();
    assert.match(await evidenceLine.textContent(), new RegExp(`订单证据 · ${lookup.detail.order_no} v${lookup.detail.order_version}`));
    const generationLine = page.locator(`#timeline [data-history="${generation.id}"]`);
    await generationLine.getByText(/提供方 · 本地规则/).waitFor();
    assert.match(await generationLine.textContent(), new RegExp(`提示词修订 ${generation.detail.prompt_revision}`));
    const drafts = page.getByRole('region', { name: '已保留的工作流草稿' });
    const summary = drafts.locator('summary').filter({ hasText: draft.subject });
    if (!(await drafts.locator('pre').isVisible())) await summary.press('Enter');
    await drafts.locator('pre').waitFor();
    assert.equal(await drafts.locator('pre').textContent(), draft.body);
    if (width === 390) await page.screenshot({ path: path.join(path.dirname(output), 'workflow-sources-390.png'), fullPage: true });
    sources.push({ width, lookup: lookup.detail, generation: generation.detail, draft_subject: draft.subject });
    await page.locator('#stats').click();
    await page.getByRole('button', { name: '字段提取正确 · 1', exact: true }).press('Enter');
    const sample = page.getByRole('region', { name: '抽检样例' }).locator('.run-sample');
    await sample.getByText('人工抽检依据 · 订单号已与执行记录核对。', { exact: true }).waitFor();
    await sample.getByText(/fixture-admin/).waitFor();
    await sample.getByText(new RegExp(`执行记录 #${history} ·`)).waitFor();
    const source = sample.locator('pre');
    await source.waitFor();
    const evidence = JSON.parse(await source.textContent());
    assert.deepEqual(evidence, { classification: 'after_sale', order_candidates: 1 });
    if (width === 390) await page.screenshot({ path: path.join(path.dirname(output), 'quality-sample-390.png'), fullPage: true });
    await sample.getByRole('button', { name: '打开关联运行' }).press('Enter');
    await page.locator(`#timeline [data-history="${history}"]:focus`).waitFor();
    quality.push({ width, run: first.id, history, evidence });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('#review-assignee').fill('fixture-admin');
  await page.locator('#review-assignment button').click();
  await page.locator('#reviewer-status').filter({ hasText: 'fixture-admin' }).waitFor();
  await page.locator('#approval-reviewer').fill('fixture-admin');
  await page.locator('#approval-filters button').click();
  await page.locator('#approval-list button').filter({ hasText: stale.id }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('#approval-list button').count(), 1);
  await page.locator('#filter-flow').fill('customer-care');
  await page.locator('#filter').selectOption('waiting-review');
  await page.locator('#run-filters button').click();
  for (const run of [first, stale]) {
    await page.locator('#run-list button').filter({ hasText: run.id }).click();
    await page.locator('#selected-run').filter({ hasText: run.id }).waitFor();
    await page.locator('#queue-reject').click();
  }
  let dropped = 0;
  await page.route('**/api/review-batches', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    dropped++;
    await route.abort('connectionreset');
  });
  await page.locator('#save-batch').click();
  await page.locator('#batch-progress').filter({ hasText: '0 / 2' }).waitFor();
  const id = await page.locator('#batch-id').inputValue();
  const staleApproval = (await api('runs/' + stale.id)).approvals.find((item) => item.state === 'pending');
  await api('runs/' + stale.id + '/approvals/review', {
    action: 'revise', revision: staleApproval.revision, changes: { recipient: 'replacement@example.test' },
  });
  const runRoute = '**/api/review-batches/' + id + '/run';
  await page.route(runRoute, async (route) => {
    const response = await route.fetch({ postData: { limit: 1 } });
    assert.equal(response.status(), 200);
    dropped++;
    await route.abort('connectionreset');
  }, { times: 1 });
  await page.locator('#run-batch').click();
  await page.locator('#batch-progress').filter({ hasText: '1 / 2' }).waitFor();
  await page.reload();
  await login();
  await page.locator('#runs-tab').click();
  await page.locator('#recent-batches option[value="' + id + '"]').waitFor({ state: 'attached' });
  await page.locator('#recent-batches').selectOption(id);
  await page.locator('#batch-progress').filter({ hasText: '1 / 2' }).waitFor();
  await page.locator('#run-batch').click();
  await page.locator('#batch-progress').filter({ hasText: '2 / 2' }).waitFor();
  const receipt = await api('review-batches/' + id);
  assert.deepEqual(receipt.items.map((item) => item.state), ['applied', 'rejected']);
  assert.equal(receipt.items[1].error, 'state-conflict');
  assert.equal(dropped, 2);
  return { assignee_filter: 'fixture-admin', evaluation_saved: true, evaluation_drilldown: quality, workflow_sources: sources, dropped_responses: dropped, restored_cursor: 1, finished_items: receipt.completed,
    outcomes: receipt.items.map((item) => item.state), stale_revision: receipt.items[1].error };
}

main().catch((error) => { process.stderr.write(String(error.stack || error) + '\n'); process.exitCode = 1; });
