'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { chromium } = require(process.env.AUTOMATION_TEST_PLAYWRIGHT || 'playwright');

const [, , origin, report] = process.argv;
const fixture = JSON.parse(process.env.AUTOMATION_TEST_RECOVERY_FIXTURE || 'null');

async function openRun(page, id) {
  const row = page.locator('#run-list button').filter({ hasText: id });
  const fetching = page.waitForResponse(response => new URL(response.url()).pathname === `/api/runs/${id}`);
  await row.press('Enter');
  const response = await fetching;
  assert.equal(response.status(), 200);
  return response.json();
}

async function expectRetry(page, run, node, reason, label) {
  assert.equal(run.retry_start.node, node);
  assert.equal(run.retry_start.reason, reason);
  const text = `${node} · ${label} · ${run.retry_start.happened_at} UTC`;
  await page.locator('#run-retry-start').filter({ hasText: text }).waitFor();
}

async function main() {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  assert.ok(report && fixture);
  const output = dirname(report);
  fs.mkdirSync(output, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const browsers = [];
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin);
      await page.getByLabel('环境凭据').fill(fixture.token);
      await page.getByRole('button', { name: '连接', exact: true }).click();
      await page.locator('#who').filter({ hasText: 'operator' }).waitFor();
      await page.locator('#runs-tab').click();
      const lease = await openRun(page, fixture.lease_run);
      await expectRetry(page, lease, 'classify', 'worker-lease', '工作进程租约过期后');
      const pending = await openRun(page, fixture.run);
      await expectRetry(page, pending, 'lookup', 'order-correction', '纠正订单后');
      assert.equal(pending.latest_receipt, null);
      assert.equal(pending.deliveries[0].state, 'unknown');
      await page.getByText('当前外发 delivery · 等待确认', { exact: true }).waitFor();
      await page.getByText('暂无已确认回执', { exact: true }).waitFor();
      await page.locator('.run-recovery').screenshot({ path: join(output, `recovery-pending-${width}.png`) });
      browsers.push({ page, width, errors });
    }
    const phone = browsers[1].page;
    const reconcilePath = `/api/deliveries/${fixture.operation}/reconcile`;
    const requested = phone.waitForResponse(response => new URL(response.url()).pathname === reconcilePath);
    await phone.getByRole('button', { name: '核对收件回执' }).press('Enter');
    const confirmed = await (await requested).json();
    assert.equal(confirmed.receipt, fixture.receipt);
    assert.equal(confirmed.replayed, false);
    for (const { page, width, errors } of browsers) {
      const run = await openRun(page, fixture.run);
      assert.equal(run.latest_receipt.receipt, fixture.receipt);
      await expectRetry(page, run, 'lookup', 'order-correction', '纠正订单后');
      const summary = `${fixture.receipt} · delivery · ${run.latest_receipt.confirmed_at} UTC`;
      await page.locator('#run-latest-receipt').filter({ hasText: summary }).waitFor();
      assert.equal(await page.locator('#run-receipt-pending').isVisible(), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await page.locator('.run-recovery').screenshot({ path: join(output, `recovery-receipt-${width}.png`) });
      assert.deepEqual(errors, []);
    }
    const headers = { Authorization: `Bearer ${fixture.token}`, 'Content-Type': 'application/json' };
    const retry = await fetch(origin + reconcilePath, { method: 'POST', headers, body: '{}' });
    assert.equal(retry.status, 200);
    const replay = await retry.json();
    assert.equal(replay.receipt, fixture.receipt);
    assert.equal(replay.replayed, true);
    const inbox = await (await fetch(`${origin}/api/inbox`, { headers })).json();
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].receipt, fixture.receipt);
    fs.writeFileSync(report, JSON.stringify({ widths: browsers.map(row => row.width), run: fixture.run,
      expired_lease_start: 'classify', correction_retry_start: 'lookup', receipt: fixture.receipt,
      replayed_receipt: true, inbox_entries: inbox.length }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
