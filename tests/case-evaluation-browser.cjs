'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {chromium} = require(process.env.AUTOMATION_PLAYWRIGHT || 'playwright');
const fixture = JSON.parse(readFileSync(0, 'utf8'));

async function main() {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await fetch(fixture.origin + '/api/health').then(response => response.ok).catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined});
  try {
    for (const width of [1366, 390]) {
      const page = await browser.newPage({viewport:{width,height:900}});
      page.setDefaultTimeout(12000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(fixture.origin);
      await page.locator('#token').fill(fixture.token);
      await page.locator('#login button').click();
      await page.locator('#cases-tab').click();
      const panel = page.locator('#case-evaluations-panel');
      await panel.locator('summary').first().click();
      const runs = page.locator('#evaluation-runs');
      await runs.selectOption(fixture.negative);
      const summary = page.locator('#evaluation-summary');
      await summary.getByText('90.00% · 证据齐全 9', {exact:true}).waitFor();
      await summary.getByText('高风险审批证据不齐 · sample-1', {exact:true}).waitFor();
      assert.equal(await page.locator('#evaluation-release').isVisible(), false);
      const sample = panel.getByText('sample-1 · 正确 · 高风险', {exact:true});
      await sample.click();
      await panel.getByText('候选 · 尝试 2', {exact:true}).waitFor();
      await page.screenshot({path:join(fixture.out, 'comparison-' + width + '.png'),fullPage:true});
      await runs.selectOption(fixture.positive);
      await summary.getByText('可审批发布', {exact:true}).waitFor();
      await page.getByText(/已回退 · 版本 1/).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('Chrome 1366 and 390: historical comparison, blockers, preserved attempts and rollback journal');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(String(error.stack || error).replaceAll(fixture.token, '[REDACTED]'));
  process.exitCode = 1;
});
