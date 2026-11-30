'use strict';

const evaluationsPath = 'cases/evaluations';
const setsPath = 'cases/evaluation-sets';
let caseEvalPlan, caseEvalReport, caseEvalRequest = 0;
const evalWrite = (path, data) => request(path, data, crypto.randomUUID());
const evalState = {ready:'待运行', paused:'已暂停', 'budget-exhausted':'预算已用尽', complete:'已完成',
  published:'已发布', 'rolled-back':'已回退'};
const evalBlock = {incomplete:'还有样本未完成', accuracy:'正确率低于门槛',
  'risk-evidence':'高风险审批证据不齐', 'live-channel-blocked':'请求真实渠道，已拦截'};
const evalDecision = {refund:'退款', close:'办结', manual:'人工处理'};
const evalAction = {'simulated-refund':'模拟退款', 'simulated-close':'模拟办结',
  'held-for-approval-evidence':'缺审批凭据', 'blocked-live-channel':'已拦截真实渠道',
  'historical-vote-denied':'历史审批拒绝', manual:'人工处理'};

function resetCaseEvaluations() {
  caseEvalRequest++;
  caseEvalPlan = caseEvalReport = undefined;
  const panel = el('case-evaluations-panel');
  panel.open = false;
  panel.hidden = true;
  for (const id of ['evaluation-freeze', 'evaluation-plan', 'evaluation-release']) el(id).reset();
  for (const id of ['evaluation-set-info', 'evaluation-plan-info', 'evaluation-summary', 'evaluation-rows', 'evaluation-releases']) el(id).replaceChildren();
  for (const [id, label] of [['evaluation-sets', '选择集合'], ['evaluation-runs', '选择评测']]) el(id).replaceChildren(new Option(label, ''));
  for (const id of ['evaluation-start', 'evaluation-controls', 'evaluation-release']) el(id).hidden = true;
}

async function loadCaseEvaluations(dataset = read('evaluation-sets'), evaluation = read('evaluation-runs')) {
  const [sets, runs] = await Promise.all([request(setsPath), request(evaluationsPath)]);
  el('evaluation-sets').replaceChildren(new Option('选择集合', ''), ...sets.map(item => new Option(item.name + ' · ' + item.sample_count + ' 条', item.dataset)));
  el('evaluation-runs').replaceChildren(new Option('选择评测', ''), ...runs.map(item =>
    new Option(item.case_type + ' · ' + (evalState[item.state] || item.state) + ' · ' + item.evaluation.slice(0, 8), item.evaluation)));
  el('evaluation-sets').value = dataset;
  el('evaluation-runs').value = evaluation;
}

el('case-evaluations-panel').addEventListener('toggle', async () => {
  if (!el('case-evaluations-panel').open || !can('author', 'approver')) return;
  for (const id of ['evaluation-freeze', 'evaluation-plan']) el(id).hidden = !can('author');
  try { await loadCaseEvaluations(); } catch (error) { msg(error.message, true); }
});

function sampleExample() {
  return {name:'after-sales-demo', origin:'synthetic', samples:Array.from({length:10}, (_, index) => (
    {id:'sample-' + (index + 1), category:'billing', amount_minor:1000, expected:'refund',
      risk:index < 2 ? 'high' : 'normal', required:index < 2 ? ['order','payment','ops','finance'] : ['order','payment'],
      approval:{operations:'approved',finance:'approved'}, evidence:{
        summary:{kind:'customer-summary',status:'billing'}, order:{kind:'order',status:'delivered'},
        payment:{kind:'payment-proof',status:'captured',ceiling_minor:20000},
        ops:{kind:'operations-approval',status:'approved'}, finance:{kind:'finance-approval',status:'approved'},
      }}
  ))};
}

action('evaluation-example', 'click', () => { el('evaluation-samples').value = JSON.stringify(sampleExample(), null, 2); });
action('evaluation-freeze', 'submit', async () => {
  const set = await evalWrite(setsPath, JSON.parse(read('evaluation-samples')));
  await loadCaseEvaluations(set.dataset);
  renderEvaluationSet(set);
});
function renderEvaluationSet(item) {
  caseFacts(el('evaluation-set-info'), item ? [['固定摘要', item.digest], ['样本数', item.sample_count],
    ['缺失证据', Object.entries(item.missing).map(([id, evidence]) => id + ' / ' + evidence.join('、')).join('；') || '齐全']] : []);
}
function resetPlan() {
  caseEvalPlan = undefined;
  el('evaluation-start').hidden = true;
  el('evaluation-plan-info').replaceChildren();
}
el('evaluation-plan').addEventListener('input', resetPlan);
action('evaluation-sets', 'change', async () => {
  resetPlan();
  const id = read('evaluation-sets');
  const item = id ? await request(setsPath + '/' + id) : undefined;
  if (read('evaluation-sets') === id) renderEvaluationSet(item);
});
function evaluationInput() {
  return {dataset:read('evaluation-sets'), case_type:read('evaluation-template'), baseline:Number(read('evaluation-baseline')),
    candidate:Number(read('evaluation-candidate')), model:read('evaluation-model'),
    minimum_accuracy_bp:Math.round(Number(read('evaluation-accuracy')) * 100),
    minimum_high_risk:Number(read('evaluation-risk')), max_units:Number(read('evaluation-budget'))};
}
action('evaluation-plan', 'submit', async () => {
  const input = evaluationInput();
  const preview = await evalWrite(evaluationsPath + '/preview', input);
  if (JSON.stringify(evaluationInput()) !== JSON.stringify(input)) return;
  caseEvalPlan = preview;
  caseFacts(el('evaluation-plan-info'), [['输入集合', preview.dataset_digest], ['预计模拟用量', preview.estimated_units + ' 单位'],
    ['预算', preview.max_units + ' 单位'], ['费率版本', preview.rate]]);
  el('evaluation-start').hidden = false;
});
action('evaluation-start', 'click', async () => {
  if (!caseEvalPlan) return;
  const result = await evalWrite(evaluationsPath, {...evaluationInput(), plan_digest:caseEvalPlan.digest});
  await loadCaseEvaluations(result.dataset, result.evaluation);
  renderCaseEvaluation(result);
});
action('evaluation-runs', 'change', async () => {
  const revision = ++caseEvalRequest;
  const id = read('evaluation-runs');
  const result = id ? await request(evaluationsPath + '/' + id) : undefined;
  if (revision === caseEvalRequest) renderCaseEvaluation(result);
});
for (const actionName of ['advance', 'pause', 'resume']) {
  action('evaluation-' + actionName, 'click', async () => {
    const id = caseEvalReport.evaluation;
    const result = await evalWrite(evaluationsPath + '/' + id + '/' + actionName, actionName === 'advance' ? {limit:5} : {});
    if (read('evaluation-runs') === id) renderCaseEvaluation(result);
  });
}

function evaluationSide(title, result) {
  const card = caseCard(title);
  if (!result) {
    card.append(caseText('p', '结果缺失 · 仍计入样本总数'));
    return card;
  }
  card.append(caseFacts(caseText('dl', ''), [['决策', evalDecision[result.decision]], ['模拟动作', evalAction[result.action]],
    ['证据引用', result.citations.join('、')], ['缺失', [...result.missing, ...result.missing_types].join('、')],
    ['运行 / 网络 (μs)', result.duration_us + ' / ' + result.network_us], ['输入摘要', result.input_digest],
    ['模拟用量', result.usage.units + ' 单位'], ['回执', result.receipt]]));
  return card;
}

function renderCaseEvaluation(item) {
  caseEvalReport = item;
  const active = item?.active_template;
  const last = item?.releases.at(-1);
  const canRelease = item?.decision.eligible && active?.template_revision === item.plan.baseline;
  const canRollback = last?.state === 'published' && active?.generation === last.generation;
  el('evaluation-release').hidden = scope.role !== 'admin' || (!canRelease && !canRollback);
  el('evaluation-publish').hidden = !canRelease;
  el('evaluation-rollback').hidden = !canRollback;
  el('evaluation-controls').hidden = !item || !can('author') || !['ready', 'paused'].includes(item.state);
  el('evaluation-advance').hidden = el('evaluation-pause').hidden = item?.state === 'paused';
  el('evaluation-resume').hidden = item?.state !== 'paused';
  const stats = (value) => (value.accuracy_bp / 100).toFixed(2) + '% · 证据齐全 ' + value.evidence_complete;
  caseFacts(el('evaluation-summary'), item ? [['状态', evalState[item.state]], ['已运行', item.completed + ' / ' + item.sample_count],
    ['基线', stats(item.summary.baseline)], ['候选', stats(item.summary.candidate)],
    ['用量', item.units + ' / ' + item.plan.max_units + ' 模拟单位'], ['当前启用版本', active?.template_revision],
    ['判定', item.decision.eligible ? '可审批发布' : item.decision.blockers.map(block => evalBlock[block.reason] + (block.samples.length ? ' · ' + block.samples.join('、') : '')).join('；')]] : []);
  el('evaluation-releases').replaceChildren(...(item?.releases || []).map(record =>
    caseText('p', evalState[record.state] + ' · 版本 ' + record.template_revision + ' · ' + record.actor + ' · ' + record.created_at)));
  el('evaluation-rows').replaceChildren(...(item?.samples || []).map(row => {
    const detail = caseText('details', '');
    detail.append(caseText('summary', row.sample_id + ' · ' + (row.result ? (row.result.candidate.correct ? '正确' : '错误') : '待运行')
      + (row.risk === 'high' ? ' · 高风险' : '')));
    detail.append(caseText('p', '预期 ' + evalDecision[row.expected] + (row.required.length ? ' · 要求 ' + row.required.join('、') : '')));
    for (const attempt of row.attempts) {
      const sides = caseText('div', '');
      sides.className = 'two';
      sides.append(evaluationSide('基线 · 尝试 ' + attempt.attempt, attempt.baseline), evaluationSide('候选 · 尝试 ' + attempt.attempt, attempt.candidate));
      detail.append(sides);
    }
    if (!row.result) detail.append(caseText('p', '暂无可比较结果'));
    if (can('author') && row.result && item.units + 2 <= item.plan.max_units && (!row.result.candidate.correct ||
      !row.result.candidate.risk_evidence || row.result.candidate.action === 'blocked-live-channel')) {
      detail.append(caseButton('重跑该样本', async () => {
        const result = await evalWrite(evaluationsPath + '/' + item.evaluation + '/retry', {sample_id:row.sample_id});
        if (read('evaluation-runs') === item.evaluation) renderCaseEvaluation(result);
      }));
    }
    return detail;
  }));
}

el('evaluation-release').addEventListener('submit', async event => {
  event.preventDefault();
  const id = caseEvalReport.evaluation;
  event.submitter.disabled = true;
  msg('');
  try {
    await evalWrite(evaluationsPath + '/' + id + '/' + event.submitter.value,
      {generation:caseEvalReport.active_template.generation, reason:read('evaluation-reason')});
    if (read('evaluation-runs') !== id) return;
    el('evaluation-reason').value = '';
    renderCaseEvaluation(await request(evaluationsPath + '/' + id));
  } catch (error) { msg(error.message, true); }
  finally { event.submitter.disabled = false; }
});
