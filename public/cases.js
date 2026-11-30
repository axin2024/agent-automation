'use strict';

const stages = { investigating: '调查中', 'needs-evidence': '待补件', review: '部门复核', decision: '拟办',
  'awaiting-votes': '待批准', 'ready-to-dispatch': '待执行', reconcile: '待查单', closed: '已办结' };
const taskNames = { investigate: '调查', 'review-operations': '运营复核', 'review-finance': '财务复核', decision: '拟办' };
const assistantNames = { classify: '案件分类', investigate: '调查摘要', recommend: '拟办意见' };
const assistantStates = { pending: '等待模型', ready: '可供复核', 'needs-human': '需要人工判断',
  interrupted: '调用中断', stale: '对应旧证据', superseded: '已被人工修订' };
const taskStages = { investigate: ['investigating', 'needs-evidence'], 'review-operations': ['review'], 'review-finance': ['review'], decision: ['decision'] };
const blockers = { investigating: '待完成调查', 'needs-evidence': '待补齐所需证据', review: '待完成部门复核', decision: '待提交拟办方案',
  'awaiting-votes': '待补齐签核', 'ready-to-dispatch': '等待连接器执行', reconcile: '待确认外部回执' };
const assistantGroups = { classify: ['investigate'], investigate: ['investigate', 'review-operations'], recommend: ['review-finance', 'decision'] };
const assignmentActions = { assign: '分派', transfer: '转派', delegate: '授权代办', revoke: '撤销代办', complete: '完成', claim: '认领' };
const voteRoles = { operations: '运营', finance: '财务' };
const decisionStates = { 'awaiting-votes': '待双签', queued: '待连接器执行', 'needs-check': '待查单', executed: '已受理并办结', invalidated: '已被新版本替代' };
const eventNames = { 'case-opened': '受理案件', 'case-stage': '阶段变更', 'case-executed': '外部回执已登记', 'case-vote': '部门签核',
  'case-evidence-stored': '登记证据', 'case-reopened': '重开案件', 'case-escalated': '逾期督办',
  ...Object.fromEntries(Object.entries(assignmentActions).map(([operation, label]) => ['case-assignment-' + operation, label + '任务'])) };
const evidenceExamples = {
  'customer-summary': ['workspace', 'issue_code', { issue_code: 'delivery' }],
  order: ['workspace', 'status', { status: 'delivered' }],
  'payment-proof': ['finance', 'status,ceiling_minor', { status: 'captured', ceiling_minor: 20000, payees: ['demo-original', 'demo-alternate'] }],
};
const exampleCaseTemplate = {
  sources: ['after-sales', 'email'],
  required_items: ['customer-summary', 'order', 'payment-proof'],
  people: { investigate: ['investigator'], 'review-operations': ['operations'], 'review-finance': ['finance'], decision: ['decision-owner'] },
  sla_minutes: { investigate: 60, 'review-operations': 120, 'review-finance': 180, decision: 240 },
  calendar: { zone: 'Asia/Shanghai', opens: 9, closes: 17, weekdays: [1, 2, 3, 4, 5], holidays: [] },
  refund_limit_minor: 25000,
  escalation_recipient: 'supervisor',
};
const templateEvidenceLabels = { 'customer-summary': '客户诉求摘要', order: '订单记录', 'payment-proof': '付款凭据' };
let activeCase;
let caseQuery = 0;
let caseListQuery = 0;
let caseTemplateVersion = 0;
let caseTemplateSession = 0;
let caseIntakeEnabled;
let pendingVote;
let voteSource;

function resetCases() {
  resetCaseEvaluations();
  activeCase = undefined;
  caseIntakeEnabled = undefined;
  caseQuery++;
  caseListQuery++;
  caseTemplateSession++;
  pendingVote = voteSource = undefined;
  if (el('case-vote').open) el('case-vote').close();
  el('case-vote-facts').replaceChildren();
  el('case-intake-policy').hidden = true;
  el('case-detail').hidden = el('case-export').hidden = el('case-metrics').hidden = el('case-supervision').hidden = true;
  for (const id of ['case-metrics-summary', 'case-overdue', 'case-reopened', 'case-metrics-aggregate']) el(id).replaceChildren();
  el('case-list').replaceChildren();
  el('case-types').replaceChildren();
  display('case-title', '案件详情');
  display('case-caption', '从待办列表打开一个案件。');
  for (const id of ['case-intake', 'case-filters', 'case-template', 'case-propose', 'case-link', 'case-reopen', 'case-evidence-form']) el(id).reset();
  el('template-case-result').replaceChildren();
  el('template-case-result').hidden = true;
  loadCaseTemplate(exampleCaseTemplate);
  setEvidenceExample();
}

function caseText(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function onCaseControl(control, event, callback) {
  control.addEventListener(event, async (event) => {
    event.preventDefault();
    const button = event.submitter || control;
    button.disabled = true;
    msg('');
    try { await callback(); } catch (error) { msg(error.message, true); } finally { button.disabled = false; }
  });
}

function caseButton(label, callback) {
  const button = caseText('button', label);
  button.className = 'secondary';
  button.type = 'button';
  onCaseControl(button, 'click', callback);
  return button;
}

function caseCard(title, detail = '') {
  const card = document.createElement('article');
  card.className = 'case-item';
  card.append(caseText('strong', title));
  if (detail) card.append(caseText('p', detail));
  return card;
}

function caseTime(time, zone = activeCase?.template.calendar.zone || 'UTC') {
  if (!time) return '';
  const timestamp = new Date(time.replace(' ', 'T').replace(/\.(\d{3})\d+/, '.$1') + (/(Z|[+-]\d\d:\d\d)$/.test(time) ? '' : 'Z'));
  return Number.isNaN(timestamp.valueOf()) ? time : new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone, dateStyle: 'short', timeStyle: 'short',
  }).format(timestamp) + ' ' + zone;
}
const fields = (text) => text.split(',').map((part) => part.trim()).filter(Boolean);
const caseGroup = (task) => ['investigate', 'review-operations'].includes(task) ? 'operator' : 'approver';
const caseMember = (task) => scope.role === caseGroup(task) && activeCase.template.people[task].includes(scope.actor);
const adminCase = () => scope.role === 'admin';

function initializeCaseTemplateStages() {
  for (const [task, title] of Object.entries(taskNames)) {
    const stage = document.createElement('fieldset');
    stage.append(caseText('legend', title));
    for (const [kind, label] of [['people', '所需角色账号（用逗号分隔）'], ['sla', '时限（工作分钟）']]) {
      const control = document.createElement('input');
      control.id = `template-case-${kind}-${task}`;
      control.required = true;
      if (kind === 'sla') {
        control.type = 'number';
        control.min = '1';
        control.max = '10080';
      }
      const field = caseText('label', label);
      field.append(control);
      stage.append(field);
    }
    el('template-case-stages').append(stage);
  }
}

function loadCaseTemplate(template) {
  caseTemplateVersion++;
  const calendar = template.calendar ?? {};
  const values = {
    sources: template.sources.join(', '), zone: calendar.zone ?? 'UTC', opens: calendar.opens ?? 9,
    closes: calendar.closes ?? 17, weekdays: (calendar.weekdays ?? [1, 2, 3, 4, 5]).join(', '),
    holidays: (calendar.holidays ?? []).join(', '), escalation: template.escalation_recipient,
    refund: template.refund_limit_minor ?? 0, workflow: template.workflow?.name ?? '',
    'workflow-revision': template.workflow?.revision ?? '',
  };
  for (const [id, value] of Object.entries(values)) el('template-case-' + id).value = value;
  for (const task of Object.keys(taskNames)) {
    el('template-case-people-' + task).value = template.people[task].join(', ');
    el('template-case-sla-' + task).value = template.sla_minutes[task];
  }
  for (const option of el('template-case-required').querySelectorAll('input')) {
    option.checked = template.required_items.includes(option.value);
  }
  writeCaseTemplateJSON(template);
}

function writeCaseTemplateJSON(template) {
  const control = el('template-case-json');
  control.value = JSON.stringify(template, null, 2);
  control.setCustomValidity('');
}

function caseTemplateDraft() {
  const value = id => read('template-case-' + id);
  const tasks = Object.keys(taskNames);
  const workflow = value('workflow');
  const workflowRevision = value('workflow-revision');
  if (Boolean(workflow) !== Boolean(workflowRevision)) throw new Error('请同时填写工作流名称和修订。');
  return {
    sources: fields(value('sources')),
    required_items: [...el('template-case-required').querySelectorAll('input:checked')].map(option => option.value),
    people: Object.fromEntries(tasks.map(task => [task, fields(value('people-' + task))])),
    sla_minutes: Object.fromEntries(tasks.map(task => [task, Number(value('sla-' + task))])),
    calendar: { zone: value('zone'), opens: Number(value('opens')), closes: Number(value('closes')),
      weekdays: fields(value('weekdays')).map(Number), holidays: fields(value('holidays')) },
    escalation_recipient: value('escalation'), refund_limit_minor: Number(value('refund')),
    workflow: workflow ? { name: workflow, revision: Number(workflowRevision) } : null,
  };
}

function renderCaseTemplate(template, title, route) {
  const result = el('template-case-result');
  const facts = document.createElement('dl');
  facts.className = 'case-facts';
  for (const [label, value] of [
    ['受理来源', template.sources.join('、')],
    ['所需证据', template.required_items.map(kind => templateEvidenceLabels[kind]).join('、')],
    ...Object.entries(taskNames).map(([task, name]) => [name, `${template.people[task].join('、')} · ${template.sla_minutes[task]} 工作分钟`]),
    ['业务时区', template.calendar.zone],
  ]) facts.append(caseText('dt', label), caseText('dd', value));
  result.replaceChildren(caseText('h3', title));
  if (route) result.append(caseText('p', route));
  result.append(facts);
  result.hidden = false;
  result.focus();
}

initializeCaseTemplateStages();

async function listCases() {
  if (!can('operator', 'approver', 'author')) return;
  const revision = ++caseListQuery;
  const query = new URLSearchParams({ limit: '50' });
  if (read('case-state')) query.set('state', read('case-state'));
  if (read('case-search')) query.set('search', read('case-search'));
  if (read('case-due')) query.set('due_before', utcTime(read('case-due')));
  if (el('case-mine').checked) query.set('mine', 'yes');
  const [records, templates] = await Promise.all([request('cases?' + query), request('case-types')]);
  if (revision !== caseListQuery) return;
  el('case-types').replaceChildren(...templates.map((record) => new Option(record.case_type, record.case_type)));
  el('case-list').replaceChildren(...records.map((record) => {
    const item = caseButton(record.subject, () => openCase(record.case_id, true));
    item.className = 'run-link';
    item.dataset.case = record.case_id;
    item.setAttribute('aria-current', String(record.case_id === activeCase?.case_id));
    item.append(caseText('span', [stages[record.state] || record.state, '轮次 ' + record.case_round,
      record.escalated ? '已督办' : '', caseTime(record.deadline, 'UTC')].filter(Boolean).join(' · ')));
    item.append(caseText('span', record.case_id));
    return item;
  }));
  if (!records.length) el('case-list').append(caseText('p', '当前筛选条件下没有案件。'));
}

async function openCase(id, focus = false) {
  const query = ++caseQuery;
  const path = 'cases/' + id;
  const [record, evidence, proposals, decisions, events] = await Promise.all(
    [path, path + '/evidence', path + '/assistant', path + '/decisions', path + '/timeline'].map((route) => request(route)));
  if (query !== caseQuery) return;
  activeCase = record;
  const url = new URL(location.href);
  url.searchParams.set('case', id);
  history.replaceState(null, '', url);
  for (const entry of el('case-list').querySelectorAll('[data-case]')) entry.setAttribute('aria-current', String(entry.dataset.case === id));
  el('case-detail').hidden = el('case-export').hidden = false;
  display('case-title', record.subject);
  display('case-caption', ['外部单号 ' + record.external_ref, record.source, record.case_id].join(' · '));
  el('case-overview').replaceChildren(...[
    stages[record.state] || record.state, '轮次 ' + record.case_round, '模板 ' + record.case_type + ' v' + record.case_type_rev,
    '证据 ' + record.evidence_rev, '到期 ' + caseTime(record.deadline), ...(record.order_no ? ['订单 ' + record.order_no] : []),
  ].map((value) => caseText('span', value)));
  const editable = !['closed', 'reconcile'].includes(record.state);
  const assistantOpen = ['investigating', 'needs-evidence', 'review', 'decision'].includes(record.state);
  el('case-evidence-form').hidden = !editable || !(adminCase() || caseMember('investigate') || caseMember('review-finance'));
  el('case-propose').hidden = !['decision', 'awaiting-votes', 'ready-to-dispatch'].includes(record.state)
    || !record.assignments.some((task) => task.case_round === record.case_round && task.task_role === 'decision' &&
      [task.assignee, task.delegate].includes(scope.actor));
  el('case-link').hidden = !can('operator') || !record.template.workflow;
  el('case-reopen').hidden = !adminCase() || record.state !== 'closed';
  for (const button of el('case-assistant-buttons').querySelectorAll('button')) {
    button.hidden = !assistantOpen || !(adminCase() || assistantGroups[button.dataset.assistant].some(caseMember));
  }
  el('case-assignments').replaceChildren(...record.assignments.map(assignmentCard));
  el('case-evidence').replaceChildren(...evidence.map(evidenceCard));
  const currentEvidence = evidence.reduce((current, item) => !current || item.evidence_rev > current.evidence_rev ? item : current, null);
  el('case-jumps').replaceChildren();
  if (record.assignments.some(task => task.case_round === record.case_round && task.state !== 'complete' &&
      (task.assignee === scope.actor || task.delegate === scope.actor))) {
    el('case-jumps').append(caseButton('定位我的待办', () => el('case-assignments').querySelector('[data-owned]')?.focus()));
  }
  if (currentEvidence) el('case-jumps').append(caseButton(`查看最新可见证据 v${currentEvidence.evidence_rev}`,
    () => showCaseTarget('case-evidence-panel', 'evidence-' + currentEvidence.evidence_id)));
  renderAssistantOpinions(proposals, assistantOpen);
  el('case-decisions').replaceChildren(...decisions.map(decisionCard));
  el('case-links').replaceChildren(...record.runs.map((run) => caseCard(run.flow + ' v' + run.graph_revision + ' · ' + run.state,
    run.run + ' · ' + run.actor + ' · ' + caseTime(run.linked_at))));
  const timeline = el('case-events');
  timeline.replaceChildren();
  for (const event of events) {
    if (event.action === 'case-opened' || (event.action === 'case-stage' && event.detail.previous_round)) {
      const round = event.detail.case_round;
      timeline.append(caseText('h4', round === 1 ? '第 1 轮 · 首次受理' : `第 ${round} 轮 · 重新受理`));
    }
    timeline.append(timelineCard(event));
  }
  if (focus) el('case-title').focus();
}

function assignmentCard(task) {
  const card = caseCard(taskNames[task.task_role] + ' · 第 ' + task.case_round + ' 轮',
    [task.assignee || '未分派', task.state, caseTime(task.due_at), '租约 ' + task.lease_rev].join(' · '));
  card.dataset.assignment = task.assignment_id;
  if (task.case_round === activeCase.case_round && task.state !== 'complete' && [task.assignee, task.delegate].includes(scope.actor)) {
    card.tabIndex = -1;
    card.dataset.owned = '';
  }
  if (task.delegate) card.append(caseText('small', '代办 ' + task.delegate + ' · ' + caseTime(task.delegated_until)));
  if (task.handoff) card.append(caseText('small', '办理说明 · ' + task.handoff));
  if (task.case_round !== activeCase.case_round || task.state === 'complete' || !taskStages[task.task_role].includes(activeCase.state)) return card;
  const available = [];
  if (caseMember(task.task_role) && !task.assignee) available.push('claim');
  if (adminCase() || task.assignee === scope.actor) available.push('assign', 'transfer', 'delegate', 'revoke');
  if (task.task_role !== 'decision' && scope.role === caseGroup(task.task_role) && [task.assignee, task.delegate].includes(scope.actor)) {
    available.push('complete');
  }
  if (available.length) card.append(assignmentForm(task, available));
  return card;
}

function caseInput(label, value = '') {
  const input = document.createElement('input');
  input.setAttribute('aria-label', label);
  input.placeholder = label;
  input.value = value;
  return input;
}

function assignmentForm(task, operations) {
  const form = document.createElement('form');
  const select = document.createElement('select');
  select.replaceChildren(...operations.map((operation) => new Option(assignmentActions[operation], operation)));
  select.setAttribute('aria-label', taskNames[task.task_role] + '操作');
  const actor = caseInput('接手账号');
  const handoff = caseInput('办理说明');
  const hours = caseInput('代办时长（小时）', '2');
  Object.assign(hours, { type: 'number', min: 1, max: 168 });
  form.append(select, actor, handoff, hours, caseText('button', '提交任务操作'));
  function updateFields() {
    actor.hidden = !['assign', 'transfer', 'delegate'].includes(select.value);
    handoff.hidden = ['claim', 'revoke'].includes(select.value);
    hours.hidden = select.value !== 'delegate';
  }
  select.addEventListener('change', updateFields);
  updateFields();
  onCaseControl(form, 'submit', async () => {
    const result = await mutateCase('assignments/' + task.task_role, { assignment_id: task.assignment_id,
      lease_rev: task.lease_rev, operation: select.value, evidence_rev: activeCase.evidence_rev,
      actor: actor.value.trim(), hours: Number(hours.value), handoff: handoff.value.trim() });
    if (result.missing?.length) msg('请先补齐已核实证据 · ' + result.missing.join('、'));
  });
  return form;
}

function evidenceCard(record) {
  const card = caseCard(record.kind + ' · 证据 ' + record.evidence_rev,
    [record.source, record.verified ? '已核实' : '待核实', record.actor, caseTime(record.captured_at)].filter(Boolean).join(' · '));
  card.id = 'evidence-' + record.evidence_id;
  card.tabIndex = -1;
  const humanGroup = {workspace: '有案件权限的工作区成员', investigation: '调查员、运营复核人', finance: '财务复核人、决策人'}[record.visibility];
  card.append(caseText('small', '用途 ' + (templateEvidenceLabels[record.kind] || record.kind)),
    caseText('small', '可见范围 ' + humanGroup), caseText('small', '授权字段 ' + (record.allowed_fields.join('、') || '无')));
  const {fragment, source_ref: reference, ...facts} = record.payload;
  const detail = document.createElement('details');
  detail.append(caseText('summary', '查看材料'));
  if (reference) detail.append(caseText('p', '来源位置 ' + reference));
  if (fragment) {
    const excerpt = caseText('blockquote', fragment);
    excerpt.className = 'case-evidence-fragment';
    excerpt.id = card.id + '-fragment';
    excerpt.tabIndex = -1;
    detail.append(excerpt);
  }
  detail.append(caseText('pre', JSON.stringify(facts, null, 2)));
  const preview = document.createElement('details');
  const fields = Object.keys(record.payload).sort().join('、');
  preview.append(caseText('summary', '预览各角色可见字段'), caseFacts(caseText('dl', ''), [
    ['案件管理员', fields], [humanGroup, fields],
    ...Object.entries(record.assistant_fields ?? {}).map(([role, keys]) => [assistantNames[role] + '助手', keys.toSorted().join('、') || '无']),
  ]));
  card.append(detail, preview);
  return card;
}

function showCaseTarget(panel, id, fragment = false) {
  const target = el(id);
  if (!target) return;
  el(panel).open = true;
  target.querySelector('details')?.setAttribute('open', '');
  const destination = (fragment && target.querySelector('.case-evidence-fragment')) || target;
  destination.focus();
  destination.scrollIntoView({block: 'nearest'});
}

function caseFacts(target, facts) {
  target.replaceChildren();
  for (const [label, value] of facts) {
    if (value === null || value === undefined || value === '') continue;
    target.append(caseText('dt', label), caseText('dd', value));
  }
  return target;
}

function timelineCard(event) {
  const detail = event.detail;
  const phase = detail.to && (stages[detail.to] || detail.to);
  const label = event.action === 'case-stage' && detail.previous_round ? '重开案件' : (eventNames[event.action] || event.action);
  const card = caseCard(label + (phase ? ' · ' + phase : ''), event.actor + ' · ' + caseTime(event.happened_at));
  if (detail.restricted) {
    card.append(caseText('small', '该事件详情受权限限制'));
  } else {
    if (detail.case_round) card.append(caseText('small', '轮次 ' + detail.case_round));
    if (detail.previous_round) card.append(caseText('p', `上一轮 ${detail.previous_round} · 重开原因 ${detail.reason}`));
    if (event.action === 'case-assignment-transfer') card.append(caseText('p', `接手人 ${detail.assignee} · ${detail.handoff}`));
    if (detail.receipt_id) card.append(caseText('code', detail.receipt_id));
    if (detail.decision_id) card.append(caseButton('查看关联决定', () => showCaseTarget('case-decision-panel', 'decision-' + detail.decision_id)));
    if (detail.evidence_id) card.append(caseButton('查看该版证据', () => showCaseTarget('case-evidence-panel', 'evidence-' + detail.evidence_id)));
    const raw = document.createElement('details');
    raw.append(caseText('summary', '事件字段'), caseText('pre', JSON.stringify(detail, null, 2)));
    card.append(raw);
  }
  return card;
}

function renderAssistantOpinions(proposals, canEdit) {
  const byID = new Map(proposals.map(proposal => [proposal.proposal_id, proposal]));
  const priorIDs = new Set(proposals.map(proposal => proposal.based_on).filter(Boolean));
  const rows = proposals.filter(proposal => proposal.based_on || !priorIDs.has(proposal.proposal_id)).map(proposal => {
    const row = document.createElement('section');
    row.className = 'case-opinion';
    row.dataset.proposal = proposal.proposal_id;
    row.tabIndex = -1;
    row.append(caseText('h4', `${assistantNames[proposal.assistant_role]} · 第 ${proposal.case_round} 轮 · 证据 v${proposal.evidence_rev}`));
    const base = byID.get(proposal.based_on);
    const comparison = document.createElement('div');
    comparison.className = base ? 'case-opinion-pair' : 'case-opinion-single';
    if (base) comparison.append(assistantCard(base, false, true));
    comparison.append(assistantCard(proposal, canEdit));
    row.append(comparison);
    if (base) {
      const changes = document.createElement('dl');
      changes.className = 'case-facts case-opinion-diff';
      const before = base.suggestion?.citations ?? [];
      const after = proposal.suggestion?.citations ?? [];
      const changed = (source, other) => source.filter(citation => !other.some(item => item.evidence_id === citation.evidence_id))
        .map(citationLabel).join('、') || '无';
      row.append(caseFacts(changes, [
        ['结论变化', base.suggestion?.label === proposal.suggestion?.label ? '结论保留' : `${base.suggestion?.label ?? '待判定'} → ${proposal.suggestion?.label ?? '待判定'}`],
        ['新增引用', changed(after, before)], ['移除引用', changed(before, after)],
      ]));
    }
    return row;
  });
  el('case-suggestions').replaceChildren(...(rows.length ? rows : [caseText('p', '暂无可见的角色意见')]));
}

const citationLabel = citation => (templateEvidenceLabels[citation.kind] || citation.kind) + ' · ' + citation.source;

function assistantCard(proposal, canEdit, prior = false) {
  const title = proposal.based_on ? (prior ? '上一版人工修订' : '人工修订') : '助手草稿';
  const card = caseCard(title + ' · ' + (assistantStates[proposal.state] || proposal.state));
  card.dataset.opinion = proposal.proposal_id;
  const facts = document.createElement('dl');
  facts.className = 'case-facts';
  card.append(caseFacts(facts, [
    ['结论', proposal.suggestion?.label ?? '待判定'], ['判断依据', proposal.suggestion?.reason], ['修订原因', proposal.suggestion?.note],
    [proposal.based_on ? '复核人' : '发起人', proposal.actor], ['模型提供方', proposal.usage?.provider], ['模型', proposal.usage?.model],
    ['记录时间', caseTime(proposal.created_at)], ['意见编号', proposal.proposal_id], ['原意见编号', proposal.based_on],
  ]));
  const citations = proposal.suggestion?.citations ?? [];
  const references = document.createElement('div');
  references.className = 'case-opinion-citations';
  references.append(caseText('small', citations.length ? '证据引用' : '无证据引用'));
  references.append(...citations.map(citation => caseButton(citationLabel(citation),
    () => showCaseTarget('case-evidence-panel', 'evidence-' + citation.evidence_id, true))));
  card.append(references);
  if (canEdit && proposal.case_round === activeCase.case_round && proposal.evidence_rev === activeCase.evidence_rev
      && ['ready', 'needs-human'].includes(proposal.state)
      && (adminCase() || assistantGroups[proposal.assistant_role].some(caseMember))) {
    const details = document.createElement('details');
    const form = document.createElement('form');
    const label = caseInput('修订结论', proposal.suggestion?.label ?? 'insufficient');
    const references = caseInput('证据编号，多个编号使用逗号隔开',
      citations.map((citation) => citation.evidence_id).join(','));
    const note = caseInput('修订原因');
    note.required = true;
    form.append(label, references, note, caseText('button', '保留修订'));
    onCaseControl(form, 'submit', async () => {
      const result = await mutateCase('assistant/revise', { based_on: proposal.proposal_id, label: label.value.trim(),
        citations: fields(references.value), note: note.value.trim() });
      el('case-suggestions').querySelector(`[data-proposal="${CSS.escape(result.proposal_id)}"]`)?.focus();
    });
    details.append(caseText('summary', '修订意见'), form);
    card.append(details);
  }
  return card;
}

function decisionCard(decision) {
  const args = decision.operational_args;
  const card = caseCard([args.kind === 'refund' ? '演示退款' : '结案', decisionStates[decision.state] || decision.state, '第 ' + decision.case_round + ' 轮'].join(' · '));
  card.id = 'decision-' + decision.decision_id;
  card.tabIndex = -1;
  card.dataset.state = decision.state;
  const facts = caseText('dl', '');
  facts.className = 'case-facts';
  card.append(caseFacts(facts, [
    ['决定编号', decision.decision_id], ['参数摘要', decision.args_hash], ['绑定证据', `v${decision.evidence_rev}`],
    ['收款方', args.payee], ['金额', args.amount_minor === undefined ? '' : `${args.amount_minor} 最小货币单位`],
    ['签核截止', caseTime(decision.expires_at)], ['签核进度', `${decision.votes.length} / ${decision.required_votes}`],
    ['外部回执', decision.receipt_id], ['外部受理时间', caseTime(decision.accepted_at)],
  ]));
  if (decision.suggestion?.reason) card.append(caseText('p', decision.suggestion.reason));
  if (decision.failure) card.append(caseText('small', '原因 ' + decision.failure));
  if (decision.retryable && (adminCase() || caseMember('review-finance'))) {
    card.append(caseButton('核对受理回执', () => mutateCase('decisions/' + decision.decision_id + '/reconcile', {})));
  }
  for (const vote of decision.votes) {
    const detail = document.createElement('details');
    detail.append(caseText('summary', `${voteRoles[vote.approval_role]} · ${vote.actor} · ${caseTime(vote.signed_at)}`),
      caseFacts(caseText('dl', ''), [['签核绑定证据', `v${vote.evidence_rev}`], ['签核绑定参数', vote.args_hash]]));
    card.append(detail);
  }
  for (const role of ['operations', 'finance']) {
    if (decision.state !== 'awaiting-votes' || !caseMember('review-' + role) ||
        decision.votes.some((vote) => vote.actor === scope.actor || vote.approval_role === role)) continue;
    const approve = caseButton('以' + voteRoles[role] + '身份批准', () => reviewCaseVote(decision, role, approve));
    card.append(approve);
  }
  return card;
}

function reviewCaseVote(decision, role, source) {
  if (el('case-vote').open) return;
  const args = decision.operational_args;
  pendingVote = {decision, role, caseID: activeCase.case_id};
  voteSource = source;
  el('case-vote-error').hidden = true;
  caseFacts(el('case-vote-facts'), [
    ['案件', activeCase.subject], ['决定编号', decision.decision_id], ['代表部门', voteRoles[role]],
    ['绑定证据', `v${decision.evidence_rev}`], ['参数摘要', decision.args_hash],
    ['收款方', args.payee], ['金额', args.amount_minor === undefined ? '' : `${args.amount_minor} 最小货币单位`],
    ['后果', args.kind === 'refund' ? '双签后将按本页参数发送演示退款请求' : '双签后将提交结案请求'],
  ]);
  el('case-vote').showModal();
  el('case-vote-title').focus();
}

function setEvidenceExample() {
  const [visibility, allowed, data] = evidenceExamples[read('case-evidence-kind')];
  el('case-evidence-visibility').value = visibility;
  el('case-evidence-fields').value = allowed;
  el('case-evidence-data').value = JSON.stringify(data, null, 2);
  el('case-evidence-reference').value = '';
  el('case-evidence-fragment').value = '';
}

async function mutateCase(section, data) {
  const id = activeCase.case_id;
  const result = await request('cases/' + id + '/' + section, { revision: activeCase.revision, ...data }, crypto.randomUUID());
  if (activeCase?.case_id === id) await Promise.all([openCase(id), listCases()]);
  return result;
}

async function enterCases() {
  switchTab('cases');
  el('case-evaluations-panel').hidden = !can('author', 'approver');
  el('case-queue-panel').hidden = !can('operator', 'approver', 'author');
  el('case-intake-panel').hidden = !can('operator', 'trigger');
  el('case-template-panel').hidden = !adminCase();
  if (adminCase() && read('template-case-escalation') === exampleCaseTemplate.escalation_recipient) {
    el('template-case-escalation').value = scope.actor;
  }
  await listCases();
  const caseID = new URL(location.href).searchParams.get('case');
  if (!activeCase && /^[a-f0-9]{32}$/.test(caseID || '') && can('operator', 'approver', 'author')) {
    try { await openCase(caseID); }
    catch (error) {
      if (error.status !== 403 && error.status !== 404) throw error;
      msg('当前凭据无法读取链接中的案件。', true);
    }
  }
}

action('cases-tab', 'click', enterCases);
action('case-vote-cancel', 'click', () => el('case-vote').close());
el('case-vote').addEventListener('close', () => {
  if (el('case-vote').open) return;
  const source = voteSource;
  pendingVote = voteSource = undefined;
  el('case-vote-facts').replaceChildren();
  if (source?.isConnected) source.focus();
});
onCaseControl(el('case-vote-form'), 'submit', async () => {
  const review = pendingVote;
  if (!review || activeCase?.case_id !== review.caseID) return;
  const {decision, role} = review;
  try {
    const receipt = await mutateCase('decisions', { proposal_id: decision.proposal_id, evidence_rev: decision.evidence_rev,
      args_hash: decision.args_hash, approval_role: role });
    if (pendingVote !== review) return;
    el('case-vote').close();
    el('decision-' + decision.decision_id)?.focus();
    msg(receipt.dispatch_state === 'queued' ? '两份批准已生效，正在等待执行回执。' : '已签核，等待另一部门批准。');
  } catch (error) {
    if (pendingVote !== review) return;
    if (error.status === 409) {
      el('case-vote').close();
      await openCase(review.caseID, true);
      msg('决定已变更或超过签核期限。请核对当前参数后再签核。', true);
      return;
    }
    el('case-vote-error').hidden = false;
    display('case-vote-error', error.message);
  }
});
action('case-filters', 'submit', listCases);
action('case-refresh', 'click', async () => { await Promise.all([listCases(), activeCase ? openCase(activeCase.case_id) : null]); });
action('case-intake', 'submit', async () => {
  const record = await request('cases', { case_type: read('case-type'), source: read('case-source'),
    external_ref: read('case-external'), customer_ref: read('case-customer'), subject: read('case-subject'),
    ...(read('case-order') ? { order_no: read('case-order') } : {}) }, crypto.randomUUID());
  msg('已受理 · ' + record.case_id);
  if (can('operator')) await Promise.all([listCases(), openCase(record.case_id)]);
});
el('case-template').addEventListener('input', event => {
  caseTemplateVersion++;
  el('template-case-result').hidden = true;
  if (event.target.id === 'template-case-json') {
    event.target.setCustomValidity('请先将 JSON 填入表单，或用表单重新生成 JSON。');
  }
});
el('case-template').addEventListener('invalid', event => {
  const parent = event.target.closest('details');
  if (parent) parent.open = true;
}, true);
action('template-case-copy', 'click', () => {
  caseTemplateVersion++;
  writeCaseTemplateJSON(caseTemplateDraft());
});
action('template-case-apply', 'click', async () => {
  const version = caseTemplateVersion;
  const result = await request('case-types/preview', { definition: JSON.parse(read('template-case-json')) });
  if (version !== caseTemplateVersion) return;
  loadCaseTemplate(result.definition);
  renderCaseTemplate(result.definition, '已将 JSON 填入表单');
});
action('case-template-preview', 'click', async () => {
  if (!el('case-template').reportValidity()) return;
  const version = caseTemplateVersion;
  const source = read('template-case-sample');
  const revision = read('template-case-revision');
  const definition = caseTemplateDraft();
  const result = await request('case-types/preview', { definition, ...(source ? { source } : {}) });
  if (version !== caseTemplateVersion) return;
  const match = result.matches ? '匹配受理来源' : '来源不匹配';
  renderCaseTemplate(result.definition, '模板预演 · 基于版本 ' + revision, source ? source + ' · ' + match : '');
  msg(source ? match : '已核对模板设置。');
});
action('case-template-open', 'click', async () => {
  const version = caseTemplateVersion;
  const name = read('template-case-type');
  const result = await request('case-types/' + encodeURIComponent(name));
  if (version !== caseTemplateVersion) return;
  el('template-case-revision').value = result.case_type_rev;
  loadCaseTemplate(result.definition);
  renderCaseTemplate(result.definition, result.case_type + ' · 版本 ' + result.case_type_rev);
});
action('case-template', 'submit', async () => {
  const version = caseTemplateVersion;
  const session = caseTemplateSession;
  const name = read('template-case-type');
  const definition = caseTemplateDraft();
  const expected = Number(read('template-case-revision'));
  const stage = el('template-case-stage').checked;
  const result = await request('case-types', { case_type: name, expected, definition, stage });
  if (session !== caseTemplateSession) return;
  if (name === read('template-case-type') && expected === Number(read('template-case-revision'))) {
    el('template-case-revision').value = result.case_type_rev;
    if (version === caseTemplateVersion) {
      loadCaseTemplate(result.definition);
      renderCaseTemplate(result.definition, result.case_type + (stage ? ' · 待评测版本 ' : ' · 已发布版本 ') + result.case_type_rev);
    }
  }
  await listCases();
  msg('模板版本 ' + result.case_type_rev + (stage ? ' 已暂存。' : ' 已发布。'));
});
function supervisionList(id, result) {
  const root = el(id);
  root.replaceChildren(...result.items.map(record => {
    const item = caseCard(record.subject, `第 ${record.case_round} 轮 · ${stages[record.state] ?? record.state}`);
    const zone = record.business_zone;
    const facts = caseFacts(caseText('dl', ''), [
      ['当前卡点', blockers[record.state]],
      ['业务到期时间', record.state === 'closed' ? undefined : caseTime(record.deadline, zone)],
      ['督办接收人', record.recipient], ['督办回执', record.escalation_id],
      ['督办时间', caseTime(record.escalated_at, zone)],
      ['上一轮办结', record.previous_closed_at ? `第 ${record.case_round - 1} 轮 · ${caseTime(record.previous_closed_at, zone)}` : undefined],
      ['上一轮外部回执', record.previous_receipt],
    ]);
    facts.className = 'case-facts';
    item.append(facts);
    for (const task of record.pending_assignments) {
      item.append(caseText('p', [taskNames[task.task_role], task.assignee ? `责任人 ${task.assignee}` : '未分派',
        task.delegate && `代办 ${task.delegate}`, caseTime(task.due_at, zone), task.handoff].filter(Boolean).join(' · ')));
    }
    const actions = caseText('div', '');
    actions.className = 'actions';
    actions.append(caseButton('打开案件', () => openCase(record.case_id, true)),
      caseButton('导出具名记录', () => downloadCase(record.case_id)));
    item.dataset.case = record.case_id;
    item.append(actions);
    return item;
  }));
  if (!result.items.length) root.append(caseText('p', '暂无案件'));
  if (result.more) root.append(caseText('p', '显示 50 件。可以在案件列表里继续按案件编号或标题查找。'));
}

async function caseMetrics(focus = false) {
  const report = await request('cases/metrics');
  caseIntakeEnabled = report.intake_enabled;
  el('case-intake-policy').hidden = false;
  display('case-intake-policy', caseIntakeEnabled ? '暂停受理新案件' : '开放案件受理');
  el('case-metrics-summary').replaceChildren(...report.by_type.map(row => caseCard(row.case_type,
    `${row.total} 件 · 重开 ${row.reopened} 件（${(100 * row.reopened / row.total).toFixed(1)}%）` +
    (row.mean_minutes === null ? '' : ` · 案件平均 ${Math.round(row.mean_minutes)} 分钟`))));
  supervisionList('case-overdue', report.overdue_cases);
  supervisionList('case-reopened', report.reopened_cases);
  write('case-metrics-aggregate', { by_stage: report.by_stage, by_type: report.by_type, decisions: report.decisions });
  el('case-metrics').hidden = true;
  el('case-supervision').hidden = false;
  if (focus) el('case-supervision').focus();
}
action('case-metrics-load', 'click', () => caseMetrics(true));
action('case-preflight', 'click', async () => {
  write('case-metrics', await request('cases/preflight'));
  el('case-metrics').hidden = false;
});
action('case-intake-policy', 'click', async () => {
  await request('cases/intake-policy', { enabled: !caseIntakeEnabled });
  await caseMetrics();
});
action('case-evidence-kind', 'change', setEvidenceExample);
action('case-evidence-form', 'submit', async () => {
  const payload = JSON.parse(read('case-evidence-data'));
  const reference = read('case-evidence-reference');
  const fragment = read('case-evidence-fragment');
  if (reference) payload.source_ref = reference;
  if (fragment) payload.fragment = fragment;
  await mutateCase('evidence', { kind: read('case-evidence-kind'), visibility: read('case-evidence-visibility'),
    source: read('case-evidence-source'), verified: el('case-evidence-verified').checked,
    allowed_fields: fields(read('case-evidence-fields')), payload });
});
for (const button of el('case-assistant-buttons').querySelectorAll('button')) {
  button.id = 'assist-case-' + button.dataset.assistant;
  action(button.id, 'click', async () => { await mutateCase('assistant/' + button.dataset.assistant, {}); });
}
action('case-propose', 'submit', async () => {
  const kind = read('case-action');
  await mutateCase('propose', { kind, reason: read('case-reason'),
    ...(kind === 'refund' ? { amount_minor: Number(read('case-amount')), payee: read('case-payee') } : {}),
    ...(read('case-based-on') ? { based_on: read('case-based-on') } : {}) });
});
async function downloadCase(id) {
  const snapshot = await request('cases/' + id + '/export');
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }));
  const download = document.createElement('a');
  download.href = url;
  download.download = 'case-' + id + '.json';
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
action('case-export', 'click', () => downloadCase(activeCase.case_id));
action('case-link', 'submit', async () => { await mutateCase('link-run', { run: read('case-run-id') }); });
action('case-reopen', 'submit', async () => { await mutateCase('reopen', { reason: read('case-reopen-reason') }); });
