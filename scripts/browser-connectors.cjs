'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { chromium } = require(process.env.AUTOMATION_TEST_PLAYWRIGHT || 'playwright');

const [, , origin, report] = process.argv;
const admin = process.env.AUTOMATION_SMOKE_TOKEN;
const reader = process.env.AUTOMATION_CONNECTOR_READER_TOKEN;
const alias = 'browser-model';
const original = randomUUID();
const replacement = randomUUID();

async function putModel(revision, secret) {
  const response = await fetch(`${origin}/api/connections/${alias}`, {
    method: 'POST', headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ capability: 'model', settings: {}, expected: revision, secret }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { connection: alias, capability: 'model', revision: revision + 1 });
}

async function connect(page, token, actor) {
  await page.getByLabel('环境凭据').fill(token);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('#who').filter({ hasText: actor }).waitFor();
  assert.equal(await page.getByLabel('环境凭据').inputValue(), '');
}

function card(page, name) {
  return page.locator('.connector-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
}

async function verify(page, name, status, expectedCode, label, value) {
  const connector = card(page, name);
  if (label) await connector.getByLabel(label).fill(value);
  const requested = page.waitForResponse(response => new URL(response.url()).pathname === `/api/connections/${name}/verify`);
  const button = connector.getByRole('button', { name: '核验配置' });
  await button.focus();
  await page.keyboard.press('Enter');
  const response = await requested;
  assert.equal(response.status(), expectedCode);
  await connector.getByRole('status').filter({ hasText: status }).waitFor();
  if (label && expectedCode === 200) assert.equal(await connector.getByLabel(label).inputValue(), '');
  assert.equal(await button.evaluate(element => element === document.activeElement), true);
  assert.doesNotMatch(await response.text(), new RegExp(`${original}|${replacement}`));
}

async function openDirectory(page) {
  const listing = page.waitForResponse(response => new URL(response.url()).pathname === '/api/connections');
  await page.locator('#connection-directory > summary').focus();
  await page.keyboard.press('Enter');
  const response = await listing;
  assert.equal(response.status(), 200);
  for (const row of await response.json()) {
    assert.deepEqual(Object.keys(row).sort(), ['capability', 'connection', 'revision']);
  }
  await card(page, alias).waitFor();
}

async function main() {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  assert.ok(report && admin && reader);
  const output = dirname(report);
  fs.mkdirSync(output, { recursive: true });
  await putModel(0, original);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const viewports = [];
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin);
      await connect(page, admin, 'fixture-admin');
      await openDirectory(page);
      if (width === 390) {
        await putModel(1, replacement);
        await verify(page, alias, '配置已变化，请刷新连接', 409);
        await page.getByRole('button', { name: '刷新连接' }).click();
      }
      await verify(page, 'orders-demo', '订单读取可用', 200, '核验订单号', 'ORD-4001');
      await verify(page, 'inbox-demo', '当前样例未通过核验', 422, '核验收件地址', 'sample@outside.test');
      await verify(page, 'inbox-demo', '收件规则通过', 200, '核验收件地址', 'sample@example.test');
      await verify(page, 'draft-demo', '模型凭据未配置', 200);
      await verify(page, alias, '模型凭据已配置', 200);
      const directory = page.locator('#connection-directory');
      assert.doesNotMatch(await directory.innerText(), new RegExp(`${original}|${replacement}|ORD-4001|sample@example\\.test`));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await directory.screenshot({ path: join(output, `connectors-${width}.png`) });

      await connect(page, reader, 'connector-reader');
      await page.getByRole('button', { name: '流程设计' }).click();
      await openDirectory(page);
      assert.equal(await directory.getByRole('button', { name: '核验配置' }).count(), 0);
      await card(page, alias).getByRole('status').filter({ hasText: '配置已登记，待核验' }).waitFor();
      assert.deepEqual(errors, []);
      viewports.push({ width, read_order: true, inbox_rule: true, model_flags: true, alias_only_for_reader: true });
      await page.close();
    }
    const denied = await fetch(`${origin}/api/connections/${alias}/verify`, {
      method: 'POST', headers: { Authorization: `Bearer ${reader}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 2, fixture: {} }),
    });
    assert.equal(denied.status, 403);
    fs.writeFileSync(report, JSON.stringify({ viewports, stale_revision: 409, reader_verify: 403, credentials_rendered: false }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
