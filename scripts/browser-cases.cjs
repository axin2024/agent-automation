'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { chromium } = require(process.env.AUTOMATION_TEST_PLAYWRIGHT || 'playwright');

async function pressTabTo(page, control) {
  await control.waitFor();
  for (let index = 0; index < 100; index++) {
    if (await control.evaluate(item => item === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  assert.fail('The expected action could not be reached by Tab.');
}

async function enter(page, control) {
  await pressTabTo(page, control);
  await page.keyboard.press('Enter');
}

async function resumeOvernight(browser, origin, output, investigator, deputy, expected) {
  const observedDates = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
  assert.notEqual(expected.prepared_date, expected.reopen_date);
  assert.equal(expected.reopen_date, observedDates.format(new Date()));
  for (const width of [1260, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    try {
      await page.goto(origin);
      await pressTabTo(page, page.locator('#token'));
      await page.keyboard.insertText(investigator);
      await enter(page, page.getByRole('button', { name: '连接', exact: true }));
      await page.locator('#who').filter({ hasText: 'investigator' }).waitFor();
      await enter(page, page.locator('#cases-tab'));
      await pressTabTo(page, page.getByRole('checkbox', { name: '仅我的待办' }));
      await page.keyboard.press('Space');
      const personalQueue = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === '/api/cases' && url.searchParams.get('mine') === 'yes';
      });
      const filter = page.getByRole('button', { name: '筛选案件', exact: true });
      await enter(page, filter);
      assert.ok((await (await personalQueue).json()).some(item => item.case_id === expected.case_id));
      await page.waitForFunction(() => !document.querySelector('#case-filters button[type=submit], #case-filters button:not([type])')?.disabled);
      const ticket = page.locator(`#case-list [data-case="${expected.case_id}"]`);
      await enter(page, ticket);
      await page.waitForFunction(() => document.activeElement.id === 'case-title');
      const openTask = page.locator(`[data-owned][data-assignment="${expected.task.assignment_id}"]`);
      await enter(page, page.getByRole('button', { name: '定位我的待办', exact: true }));
      assert.equal(await openTask.evaluate(item => item === document.activeElement), true);
      const taskSummary = await openTask.innerText();
      assert.ok(taskSummary.includes(`租约 ${expected.task.lease_rev}`));
      assert.ok(taskSummary.includes(expected.complete_handoff));
      const evidenceButton = page.getByRole('button', { name: '查看最新可见证据 v2', exact: true });
      await enter(page, evidenceButton);
      const evidence = page.locator(`#evidence-${expected.evidence.evidence_id}`);
      assert.equal(await evidence.evaluate(item => item === document.activeElement), true);
      assert.match(await evidence.innerText(), /order · 证据 2/);
      assert.equal(await page.locator('#case-evidence .case-item').count(), 2);
      await enter(page, page.locator('#case-timeline-panel summary').first());
      await page.getByText('接手人 investigator · ' + expected.complete_handoff, { exact: true }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: join(dirname(output), `overnight-case-${width}.png`), fullPage: true });
      const oldQueue = await page.request.get(origin + '/api/cases?mine=yes', { headers: { Authorization: `Bearer ${deputy}` } });
      assert.equal(oldQueue.status(), 200);
      assert.ok(!(await oldQueue.json()).some(item => item.case_id === expected.case_id));
    } finally {
      await page.context().close();
    }
  }
  return { case_id: expected.case_id, prepared_date: expected.prepared_date, reopen_date: expected.reopen_date,
    assignment_id: expected.task.assignment_id, lease_rev: expected.task.lease_rev, original_deadline: expected.task.due_at,
    visible_evidence_id: expected.evidence.evidence_id, visible_evidence_rev: expected.evidence.evidence_rev };
}

async function main() {
  const [, , origin, output] = process.argv;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(output);
  const profiles = {
    'fixture-admin': process.env.AUTOMATION_SMOKE_TOKEN,
    investigator: process.env.AUTOMATION_CASE_TOKEN_INVESTIGATOR,
    operations: process.env.AUTOMATION_CASE_TOKEN_OPERATIONS,
    finance: process.env.AUTOMATION_CASE_TOKEN_FINANCE,
    'decision-owner': process.env.AUTOMATION_CASE_TOKEN_DECISION_OWNER,
  };
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const overnightFixture = JSON.parse(process.env.AUTOMATION_CASE_OVERNIGHT || 'null');
    const overnight = overnightFixture ? await resumeOvernight(browser, origin, output,
      profiles.investigator, process.env.AUTOMATION_CASE_TOKEN_DEPUTY, overnightFixture) : null;
    const page = await browser.newPage({ viewport: { width: 1260, height: 900 }, acceptDownloads: true });
    const errors = [];
    const failures = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('response', (response) => { if (response.status() >= 400) failures.push([response.status(), response.url()]); });
    const api = async (path, actor = 'fixture-admin') => {
      const request = await page.request.get(origin + '/api/' + path, { headers: { Authorization: 'Bearer ' + profiles[actor] } });
      assert.equal(request.status(), 200);
      return request.json();
    };
    const login = async (actor, id) => {
      assert.ok(profiles[actor]);
      await page.locator('#token').fill(profiles[actor]);
      await page.getByRole('button', { name: '连接', exact: true }).click();
      await page.locator('#who').filter({ hasText: actor }).waitFor();
      await page.locator('#cases-tab').click();
      if (id) {
        await page.locator('#case-list button').filter({ hasText: id }).click();
        await page.locator('#case-title').filter({ hasText: 'Package arrived damaged' }).waitFor();
      }
    };
    const waitForText = (selector, value) => page.locator(selector).filter({ hasText: value }).waitFor();
    const task = async (role, operation) => {
      const labels = { investigate: '调查操作', 'review-operations': '运营复核操作', 'review-finance': '财务复核操作', decision: '拟办操作' };
      const select = page.getByLabel(labels[role], { exact: true });
      await select.selectOption(operation);
      await select.locator('..').getByRole('button', { name: '提交任务操作' }).click();
    };

    await page.goto(origin);
    await login('fixture-admin');
    await page.locator('#case-template-panel > summary').click();
    const templateForm = page.locator('#case-template');
    const templateResult = page.getByRole('region', { name: '模板核对结果', exact: true });
    const investigation = templateForm.getByRole('group', { name: '调查', exact: true });
    await templateForm.getByLabel('模板', { exact: true }).fill('returns-pickup');
    await templateForm.getByLabel('受理来源（用逗号分隔）').fill('after-sales, pickup');
    await templateForm.getByRole('checkbox', { name: '订单记录' }).uncheck();
    await investigation.getByLabel('所需角色账号（用逗号分隔）').fill('investigator, deputy');
    await investigation.getByLabel('时限（工作分钟）').fill('75');
    const sample = templateForm.getByLabel('预演来源');
    for (const width of [1260, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await sample.fill('email');
      await page.locator('#case-template-preview').press('Enter');
      await templateResult.getByText('email · 来源不匹配', { exact: true }).waitFor();
      await sample.fill('pickup');
      await page.locator('#case-template-preview').press('Enter');
      await templateResult.getByText('pickup · 匹配受理来源', { exact: true }).waitFor();
      await templateResult.getByText('客户诉求摘要、付款凭据', { exact: true }).waitFor();
      await templateResult.getByText('deputy、investigator · 75 工作分钟', { exact: true }).waitFor();
      await page.waitForFunction(() => document.activeElement.id === 'template-case-result');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await templateResult.screenshot({ path: join(dirname(output), `case-template-preview-${width}.png`) });
    }
    await templateForm.getByRole('button', { name: '发布模板', exact: true }).press('Enter');
    await templateResult.getByRole('heading', { name: 'returns-pickup · 已发布版本 1', exact: true }).waitFor();
    const savedTemplate = await api('case-types/returns-pickup');
    assert.deepEqual([savedTemplate.case_type_rev, savedTemplate.definition.sources, savedTemplate.definition.required_items,
      savedTemplate.definition.people.investigate, savedTemplate.definition.sla_minutes.investigate],
    [1, ['after-sales', 'pickup'], ['customer-summary', 'payment-proof'], ['deputy', 'investigator'], 75]);
    assert.ok(!(await api('cases')).some(item => item.case_type === 'returns-pickup'));
    await investigation.getByLabel('时限（工作分钟）').fill('15');
    await page.locator('#case-template-open').press('Enter');
    await templateResult.getByRole('heading', { name: 'returns-pickup · 版本 1', exact: true }).waitFor();
    assert.equal(await investigation.getByLabel('时限（工作分钟）').inputValue(), '75');
    await templateForm.getByText('JSON 编辑', { exact: true }).press('Enter');
    await templateForm.getByRole('button', { name: '用表单生成 JSON' }).press('Enter');
    const json = templateForm.getByLabel('模板 JSON');
    const imported = JSON.parse(await json.inputValue());
    imported.sla_minutes.investigate = 80;
    await json.fill(JSON.stringify(imported));
    await templateForm.getByRole('button', { name: '将 JSON 填入表单' }).press('Enter');
    await templateResult.getByRole('heading', { name: '已将 JSON 填入表单', exact: true }).waitFor();
    assert.equal(await investigation.getByLabel('时限（工作分钟）').inputValue(), '80');
    assert.equal((await api('case-types/returns-pickup')).definition.sla_minutes.investigate, 75);
    await page.setViewportSize({ width: 1260, height: 900 });
    await login('fixture-admin');
    await templateForm.waitFor();
    await page.locator('#case-template-preview').click();
    await waitForText('#message', '匹配受理来源');
    await page.getByRole('button', { name: '发布模板' }).click();
    await waitForText('#message', '模板版本 1');
    await page.locator('#case-intake-panel summary').click();
    for (const [field, value] of Object.entries({ external: 'browser-returns-1', customer: 'demo-customer',
      order: 'ORD-4001', subject: 'Package arrived damaged' })) await page.locator('#case-' + field).fill(value);
    await page.getByRole('button', { name: '受理', exact: true }).click();
    await waitForText('#case-title', 'Package arrived damaged');
    const caseID = (await api('cases')).find(item => item.external_ref === 'browser-returns-1').case_id;
    const paymentPassage = '入账回执 7，已捕获 210.00。\n批准前请核对原付款方。';
    for (const [index, kind] of ['customer-summary', 'order', 'payment-proof'].entries()) {
      await page.locator('#case-evidence-kind').selectOption(kind);
      if (kind === 'payment-proof') {
        const evidenceData = page.locator('#case-evidence-data');
        const data = JSON.parse(await evidenceData.inputValue());
        await evidenceData.fill(JSON.stringify({...data, ceiling_minor: 21000}));
        await page.getByLabel('来源位置').fill('模拟账单，第 3 页，第 2 段');
        await page.getByLabel('原始段落').fill(paymentPassage);
      }
      await page.locator('#case-evidence-verified').check();
      await page.getByRole('button', { name: '登记证据' }).click();
      await waitForText('#case-overview', '证据 ' + (index + 1));
    }
    await login('investigator', caseID);
    assert.equal(await page.locator('#case-evidence .case-item').count(), 2);
    assert.equal((await api(`cases/${caseID}/evidence`, 'investigator')).some(record => record.kind === 'payment-proof'), false);
    await task('investigate', 'claim');
    await page.getByLabel('调查操作', { exact: true }).locator('option[value="complete"]').waitFor({ state: 'attached' });
    const reopenURL = page.url();
    assert.equal(new URL(reopenURL).searchParams.get('case'), caseID);
    await page.reload();
    await page.locator('#token').fill(profiles.investigator);
    await page.getByRole('button', {name: '连接', exact: true}).press('Enter');
    await waitForText('#case-title', 'Package arrived damaged');
    await page.getByRole('button', {name: '定位我的待办'}).press('Enter');
    assert.equal(await page.locator('[data-owned]').evaluate(item => item === document.activeElement), true);
    await page.getByRole('button', {name: '查看最新可见证据 v2'}).press('Enter');
    assert.match(await page.evaluate(() => document.activeElement.textContent), /order · 证据 2/);
    const assistantPanel = page.locator('#case-assistant-panel');
    const showOpinions = async () => {
      if (!(await assistantPanel.evaluate(panel => panel.open))) await assistantPanel.locator('summary').first().press('Enter');
    };
    await showOpinions();
    await assistantPanel.getByRole('button', {name: '调查摘要', exact: true}).press('Enter');
    const investigationOpinion = assistantPanel.locator('.case-opinion').filter({hasText: '调查摘要 · 第 1 轮'});
    await investigationOpinion.getByText('delivered', {exact: true}).waitFor();
    const investigationProposal = await investigationOpinion.getAttribute('data-proposal');
    assert.match(await investigationOpinion.textContent(), /openai-compatible-loopback/);
    await task('investigate', 'complete');
    await waitForText('#case-overview', '部门复核');
    await login('operations', caseID);
    await task('review-operations', 'claim');
    await page.getByLabel('运营复核操作', { exact: true }).locator('option[value="complete"]').waitFor({ state: 'attached' });
    await task('review-operations', 'complete');
    await waitForText('#case-assignments', 'operations · complete');
    await login('finance', caseID);
    assert.equal(await page.locator('#case-evidence .case-item').count(), 3);
    await showOpinions();
    await assistantPanel.getByRole('button', {name: '拟办意见', exact: true}).press('Enter');
    const recommendations = assistantPanel.locator('.case-opinion').filter({hasText: '拟办意见 · 第 1 轮'});
    await recommendations.getByText('refund', {exact: true}).waitFor();
    assert.equal(await investigationOpinion.count(), 0);
    const modelProposal = await recommendations.getAttribute('data-proposal');
    const [{suggestion: originalSuggestion}] = (await api('cases/' + caseID + '/assistant')).filter(item => item.proposal_id === modelProposal);
    assert.equal(originalSuggestion.citations.length, 2);
    await recommendations.getByText('修订意见', {exact: true}).press('Enter');
    await recommendations.getByLabel('修订结论').fill('insufficient');
    await recommendations.getByLabel('证据编号，多个编号使用逗号隔开').fill(originalSuggestion.citations[0].evidence_id);
    await recommendations.getByLabel('修订原因').fill('付款资料待重新核验。');
    await recommendations.getByRole('button', {name: '保留修订', exact: true}).press('Enter');
    await recommendations.getByText('refund → insufficient', {exact: true}).waitFor();
    const humanProposal = await recommendations.getAttribute('data-proposal');
    await page.locator(`[data-proposal="${humanProposal}"]:focus`).waitFor();
    const revision = (await api('cases/' + caseID + '/assistant')).find(item => item.proposal_id === humanProposal);
    assert.equal(revision.based_on, modelProposal);
    assert.deepEqual(revision.suggestion.citations, originalSuggestion.citations.slice(0, 1));
    await task('review-finance', 'claim');
    await page.getByLabel('财务复核操作', { exact: true }).locator('option[value="complete"]').waitFor({ state: 'attached' });
    await task('review-finance', 'complete');
    await waitForText('#case-overview', '拟办');
    await login('fixture-admin', caseID);
    await showOpinions();
    const opinionPanels = recommendations.locator('.case-opinion-pair > article');
    const oldCitation = opinionPanels.first().getByRole('button', {name: /付款凭据/});
    const opinionWidths = [];
    for (const width of [1260, 390]) {
      await page.setViewportSize({width, height: 900});
      await investigationOpinion.getByText('delivered', {exact: true}).waitFor();
      await recommendations.getByText('refund → insufficient', {exact: true}).waitFor();
      assert.equal(await opinionPanels.count(), 2);
      assert.equal(await opinionPanels.first().getByText('助手草稿 · 已被人工修订', {exact: true}).count(), 1);
      assert.equal(await opinionPanels.last().getByRole('button', {name: /付款凭据/}).count(), 0);
      const [originalRect, revisedRect] = await opinionPanels.evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()));
      assert.equal(originalRect.top === revisedRect.top, width > 800);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await oldCitation.press('Enter');
      const evidenceId = 'evidence-' + originalSuggestion.citations[1].evidence_id;
      const evidence = page.locator('#'+evidenceId);
      assert.equal(await page.evaluate(() => document.activeElement.id), evidenceId + '-fragment');
      assert.equal(await evidence.locator('blockquote').textContent(), paymentPassage);
      await evidence.getByText('来源位置 模拟账单，第 3 页，第 2 段', {exact: true}).waitFor();
      const preview = evidence.locator('details').filter({has: page.getByText('预览各角色可见字段', {exact: true})});
      const summary = preview.getByText('预览各角色可见字段', {exact: true});
      if (await preview.getAttribute('open') === null) await summary.press('Enter');
      const humanFields = 'ceiling_minor、fragment、payees、source_ref、status';
      assert.deepEqual(await preview.locator('dt, dd').allTextContents(), ['案件管理员', humanFields,
        '财务复核人、决策人', humanFields, '案件分类助手', '无', '调查摘要助手', '无', '拟办意见助手', 'ceiling_minor、status']);
      await evidence.screenshot({path: join(dirname(output), `case-evidence-source-${width}.png`)});
      await recommendations.screenshot({path: join(dirname(output), `case-opinion-diff-${width}.png`)});
      opinionWidths.push(width);
    }
    await page.setViewportSize({width: 1260, height: 900});
    await login('decision-owner', caseID);
    await task('decision', 'claim');
    await page.locator('#case-payee').fill('demo-original');
    await page.locator('#case-reason').fill('The damage was documented and the payment was verified.');
    await page.getByRole('button', { name: '提交待批准决定' }).click();
    await waitForText('#case-overview', '待批准');
    const [original] = await api('cases/' + caseID + '/decisions');
    await login('operations', caseID);
    await page.getByRole('button', { name: '以运营身份批准' }).press('Enter');
    await waitForText('#case-vote-facts', original.args_hash);
    await page.getByRole('button', {name: '确认签核'}).press('Enter');
    await waitForText('#message', '等待另一部门批准');
    await login('finance', caseID);
    await page.getByRole('button', { name: '以财务身份批准' }).press('Enter');
    await waitForText('#case-vote-facts', original.args_hash);
    const currentCase = await api('cases/' + caseID);
    const revised = await page.request.post(`${origin}/api/cases/${caseID}/propose`, {
      headers: {Authorization: `Bearer ${profiles['decision-owner']}`, 'Idempotency-Key': 'browser-revised-parameters'},
      data: {revision: currentCase.revision, kind: 'refund', amount_minor: 12500, payee: 'demo-alternate', reason: 'The updated payment evidence identifies another destination.'},
    });
    assert.equal(revised.status(), 201, await revised.text());
    const replacement = await revised.json();
    assert.notEqual(original.args_hash, replacement.args_hash);
    const [stale] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith(`/cases/${caseID}/decisions`) && response.request().method() === 'POST'),
      page.getByRole('button', {name: '确认签核'}).press('Enter'),
    ]);
    assert.equal(stale.status(), 409);
    await waitForText('#message', '请核对当前参数');
    const previous = page.locator('#decision-' + original.decision_id);
    await previous.getByText('已被新版本替代', {exact: false}).waitFor();
    await previous.locator('summary').press('Enter');
    await previous.getByText('签核绑定参数', {exact: true}).waitFor();
    assert.equal(await previous.getByText(original.args_hash, {exact: true}).count(), 2);
    await login('operations', caseID);
    await page.getByRole('button', { name: '以运营身份批准' }).press('Enter');
    await waitForText('#case-vote-facts', replacement.args_hash);
    await waitForText('#case-vote-facts', 'demo-alternate');
    await page.getByRole('button', {name: '确认签核'}).press('Enter');
    await waitForText('#message', '等待另一部门批准');
    await login('finance', caseID);
    await page.getByRole('button', { name: '以财务身份批准' }).press('Enter');
    await waitForText('#case-vote-facts', replacement.args_hash);
    await page.getByRole('button', {name: '确认签核'}).press('Enter');
    await waitForText('#message', '两份批准已生效');
    let decision;
    for (let attempt = 0; attempt < 30; attempt++) {
      [decision] = await api('cases/' + caseID + '/decisions');
      if (decision?.receipt_id) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(decision.receipt_id);
    assert.equal(decision.state, 'executed');
    assert.equal(decision.outcome.amount_minor, 12500);
    assert.equal(decision.votes.length, 2);
    assert.ok(decision.votes.every(vote => vote.args_hash === replacement.args_hash));
    await page.setViewportSize({ width: 390, height: 844 });
    await login('fixture-admin', caseID);
    await waitForText('#case-overview', '已办结');
    await waitForText('#case-decisions', decision.receipt_id);
    await page.locator('#case-timeline-panel summary').first().click();
    const closed = page.locator('#case-events .case-item').filter({hasText: decision.receipt_id});
    await closed.getByRole('button', {name: '查看关联决定'}).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'decision-' + decision.decision_id);
    const dimensions = await page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth }));
    assert.ok(dimensions.width <= dimensions.viewport, JSON.stringify(dimensions));
    await page.setViewportSize({width: 320, height: 760});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#case-export').click()]);
    const snapshot = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    assert.equal(snapshot.case.case_id, caseID);
    assert.equal(snapshot.decisions[0].receipt_id, decision.receipt_id);
    assert.equal(snapshot.timeline.filter((event) => event.action === 'case-executed').length, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(failures, [[409, `${origin}/api/cases/${caseID}/decisions`]]);
    if (process.env.V3_QA_DIR) {
      const {join, dirname} = require('node:path');
      const {checkWorkbench} = require(join(process.env.V3_QA_DIR, 'workbench-qa.cjs'));
      await checkWorkbench(chromium, browser, {
        project: 'agent-automation', target: reopenURL, output: join(dirname(output), 'workbench'),
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        content: '#case-title', control: '#case-export', expectedText: 'Package arrived damaged',
        prepare: async guest => {
          await guest.locator('#token').fill(profiles['fixture-admin']);
          await guest.getByRole('button', {name: '连接', exact: true}).press('Enter');
          await guest.locator('#case-title').filter({hasText: 'Package arrived damaged'}).scrollIntoViewIfNeeded();
          await guest.locator('#case-decisions').getByText(decision.receipt_id, {exact: false}).first().waitFor();
        },
        milestones: ['navigation to saved case', 'administrator authentication', 'closed case title visible'],
      });
    }
    const supervision = [];
    if (overnightFixture?.supervision) {
      const expected = overnightFixture.supervision;
      const reason = 'The repaired parcel was returned again.';
      await page.setViewportSize({width: 1260, height: 900});
      await page.locator('#case-reopen-reason').fill(reason);
      await page.locator('#case-reopen button').press('Enter');
      await waitForText('#case-overview', '轮次 2');
      const templatePanel = page.locator('#case-template-panel');
      if (await templatePanel.getAttribute('open') === null) await templatePanel.locator('summary').first().click();
      for (const width of [1260, 390]) {
        await page.setViewportSize({width, height: 900});
        await page.locator('#case-metrics-load').press('Enter');
        const overdue = page.locator(`#case-overdue [data-case="${expected.case_id}"]`);
        await overdue.getByText(expected.escalation_id, {exact: true}).waitFor();
        await overdue.getByText('fixture-admin', {exact: true}).waitFor();
        await overdue.getByText('待完成调查', {exact: true}).waitFor();
        await overdue.getByText(/责任人 investigator/).waitFor();
        await overdue.getByText(/09:30 Asia\/Shanghai/).first().waitFor();
        const reopened = page.locator(`#case-reopened [data-case="${caseID}"]`);
        await reopened.getByText(decision.receipt_id, {exact: true}).waitFor();
        await reopened.getByText('第 2 轮 · 调查中', {exact: true}).waitFor();
        await reopened.getByText(/未分派/).waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (width === 390) await page.screenshot({path: join(dirname(output), 'case-supervision-390.png'), fullPage: true});
        const [named] = await Promise.all([page.waitForEvent('download'), overdue.getByRole('button', {name: '导出具名记录'}).press('Enter')]);
        const namedExport = JSON.parse(fs.readFileSync(await named.path(), 'utf8'));
        assert.equal(namedExport.case.template.calendar.zone, 'Asia/Shanghai');
        assert.equal(namedExport.case.escalations[0].escalation_id, expected.escalation_id);
        assert.equal(namedExport.case.assignments[0].assignment_id, expected.assignment_id);
        assert.equal(namedExport.case.assignments[0].assignee, 'investigator');
        await reopened.getByRole('button', {name: '打开案件'}).press('Enter');
        await page.locator('#case-title:focus').waitFor();
        if (await page.locator('#case-timeline-panel').getAttribute('open') === null) {
          await page.locator('#case-timeline-panel summary').first().click();
        }
        await page.getByRole('heading', {name: '第 1 轮 · 首次受理'}).waitFor();
        await page.getByRole('heading', {name: '第 2 轮 · 重新受理'}).waitFor();
        await page.getByText('上一轮 1 · 重开原因 ' + reason, {exact: true}).waitFor();
        assert.equal((await api('cases/' + caseID + '/decisions')).filter(x => x.receipt_id === decision.receipt_id).length, 1);
        supervision.push({width, overdue_case: expected.case_id, escalation_id: expected.escalation_id, owner: 'investigator',
          delegate: namedExport.case.assignments[0].delegate, reopened_case: caseID, round: 2, previous_receipt: decision.receipt_id});
      }
    }
    assert.deepEqual(errors, []);
    fs.writeFileSync(output, JSON.stringify({ browser: browser.version(), mobile_css_width: dimensions.viewport, browser_errors: errors,
      token_roles: Object.keys(profiles), case_id: caseID, evidence_count: snapshot.evidence.length, decision_id: decision.decision_id,
      receipt_id: decision.receipt_id, amount_minor: decision.outcome.amount_minor, signatures: decision.votes.length,
      final_state: snapshot.case.state, persisted_round: supervision[0]?.round ?? 1, timeline_events: snapshot.timeline.length, export_verified: true,
      stale_signoff_http: stale.status(), old_decision_id: original.decision_id, old_parameter_hash: original.args_hash, applied_parameter_hash: replacement.args_hash,
      mobile_widths: [390, 320], reopened_from_case_link: true, overnight, supervision,
      opinion_comparison: {widths: opinionWidths, investigation_proposal: investigationProposal, model_proposal: modelProposal,
        human_proposal: humanProposal, original_citations: originalSuggestion.citations, revised_citations: revision.suggestion.citations} }, null, 2) + '\n');
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
