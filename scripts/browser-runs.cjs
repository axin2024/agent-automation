'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { chromium } = require(process.env.AUTOMATION_TEST_PLAYWRIGHT || 'playwright');

const [, , origin, report] = process.argv;
const token = process.env.AUTOMATION_SMOKE_TOKEN;

async function api(path, data) {
  const headers = { Authorization: `Bearer ${token}` };
  const options = { headers };
  if (data !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.method = 'POST';
    options.body = JSON.stringify(data);
  }
  const response = await fetch(`${origin}/api/${path}`, options);
  assert.equal(response.status, 200, `${path} returned ${response.status}`);
  return response.json();
}

async function main() {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  assert.ok(report && token);
  const output = dirname(report);
  fs.mkdirSync(output, { recursive: true });
  const correlationKey = `<${'paired-'.repeat(22)}@example.test>`;
  const event = { message: correlationKey, sender: 'sample@example.test', subject: 'Inquiry', body: 'Business hours?' };
  const scheduledAt = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const active = await api('flows/customer-care/events', { source: 'crm-import', event });
  const upcoming = await api('flows/customer-care/events', { source: 'mailbox', event, scheduled_at: scheduledAt });
  const replay = await api('flows/customer-care/events', { source: 'crm-import', event });
  assert.notEqual(active.id, upcoming.id);
  assert.equal(replay.id, active.id);
  assert.equal(replay.replayed, true);
  const fixture = [
    { id: active.id, created_at: active.created_at, source: 'crm-import' },
    { id: upcoming.id, created_at: upcoming.created_at, source: 'mailbox' },
  ];
  const listing = await api('runs?flow=customer-care');
  for (const item of fixture) {
    const row = listing.runs.find(run => run.id === item.id);
    assert.equal(row?.source, item.source);
    assert.equal(row.event_id, correlationKey);
  }
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const viewports = [];
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 940 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin);
      await page.getByLabel('环境凭据').fill(token);
      await page.getByRole('button', { name: '连接', exact: true }).click();
      await page.locator('#who').filter({ hasText: 'fixture-admin' }).waitFor();
      await page.locator('#runs-tab').click();
      for (const item of fixture) {
        const summary = `${item.created_at} UTC · 来源 ${item.source} · 关联键 ${correlationKey}`;
        const row = page.locator('#run-list button').filter({ hasText: item.id });
        await row.getByText(summary, { exact: true }).waitFor();
        await row.focus();
        const opened = page.waitForResponse(response => new URL(response.url()).pathname === `/api/runs/${item.id}`);
        await page.keyboard.press('Enter');
        const detail = await (await opened).json();
        assert.equal(detail.id, item.id);
        assert.equal(detail.source, item.source);
        assert.equal(detail.event_id, correlationKey);
        const details = page.locator('#run-trigger').filter({ hasText: summary });
        await details.waitFor();
        assert.equal(await details.innerText(), summary);
      }
      assert.match(await page.locator('#selected-run').innerText(), /最早执行 .+ UTC/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      assert.deepEqual(errors, []);
      await page.locator('#operations .detail').screenshot({ path: join(output, `trigger-${width}.png`) });
      viewports.push({ width, correct_rows: fixture.length, keyboard: true, no_horizontal_scroll: true });
      await page.close();
    }
    fs.writeFileSync(report, JSON.stringify({ viewports, fixture, event_id: correlationKey, scheduled_at: scheduledAt, same_source_replayed: true }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
