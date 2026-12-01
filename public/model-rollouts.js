'use strict';
const el = id => document.getElementById(id);
let token = '', current = '';
const status = message => { el('status').textContent = message; };
const element = (tag, text) => { const n = document.createElement(tag); n.textContent = text; return n; };
async function api(path, body) {
  const options = {headers:{Authorization:'Bearer ' + token}};
  if (body !== undefined) Object.assign(options, {method:'POST', headers:{...options.headers,'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify(body)});
  const r = await fetch('/api/model-rollouts' + path, options);
  const data = await r.json();
  if (!r.ok) throw Error(data.message || data.error?.message || JSON.stringify(data));
  return data;
}
function action(label, fn) {
  const b = element('button',label); b.type = 'button';
  b.onclick = async () => { b.disabled = true; try {await fn();} catch(e){status(e.message);} finally{b.disabled=false;} }; return b;
}
async function reload() {
  const rows = await api(''); el('runs').replaceChildren();
  if (!rows.length) el('runs').textContent='尚无模型授权。';
  rows.forEach(r => el('runs').append(action(r.case_type+' · '+r.stage+' · '+r.rollout.slice(0,8),()=>show(r.rollout))));
  if(current) await show(current);
}
async function mutate(path, data={}) {await api('/'+current+path,data); await reload();status('已保存并回读。');}
async function show(id) {
  const r = await api('/'+id); current=id; el('detail').hidden=false;
  el('title').textContent=r.case_type+' · '+r.stage;
  const s=r.summary;
  el('totals').textContent=r.rollout+' · '+r.config.model+' · '+r.config.purpose+' · 允许字段 '+r.config.fields.join(', ')+' · 已评分 '+s.scored+'/'+s.total+' · 正确 '+s.correct+' · 待复核 '+s.unreviewed+' · '+(r.config.backend==='replay'?'模拟':'实测')+'费用 '+s.cost_milli/1000+' 单位 · 未知计量 '+s.unknown;
  const actions=el('actions'); actions.replaceChildren();
  if(r.stage==='shadow'){
    const cohort=element('input','');cohort.placeholder='入组选定的样例编号，用逗号分隔';cohort.setAttribute('aria-label','入组样例编号');
    actions.append(cohort,action('开放灰度',()=>mutate('/canary',{revision:r.revision,cohort:cohort.value.split(',').map(v=>v.trim())})));
  }
  if(r.stage!=='stopped') actions.append(action('停止入组',()=>mutate('/stop',{revision:r.revision})));
  if(r.authorized) actions.append(action('撤回授权',()=>mutate('/revoke',{revision:r.revision})));
  for(const k of ['routes','handoffs','requests']) el(k).replaceChildren();
  if(!r.routes.length) el('routes').textContent='尚无入组案件。';
  if(!r.handoffs.length) el('handoffs').textContent='当前没有待接管任务。';
  for(const t of r.routes){
    const n=element('article',t.case_id+' · '+t.branch+' · 模板 v'+t.template_revision);
    if(t.branch==='candidate'&&r.stage==='canary') n.append(action('生成案件建议',()=>mutate('/cases/'+t.case_id+'/queue')));
    el('routes').append(n);
  }
  for(const h of r.handoffs){
    const n=element('article',h.request_id+' · '+h.reason+' · 移交 '+h.transferred_by+' · 接手 '+(h.accepted_by||'待接手'));
    if(!h.accepted_by)n.append(action('接手',()=>mutate('/requests/'+h.request_id+'/accept')));
    el('handoffs').append(n);
  }
  for(const q of r.requests){
    const n=element('details',''); n.append(element('summary',q.item+' · '+q.state+' · '+(q.result?.decision||'等待建议')));
    n.append(element('p',q.request_id+' · 基线 '+(q.baseline?.decision||'—')+' · 原标注 '+(q.expected_label||'—')+' · 当前 '+(q.reference||'—')));
    n.append(element('p','计量 '+(q.meter?q.meter.prompt_tokens+' 输入 / '+q.meter.completion_tokens+' 输出 · '+q.cost_milli/1000+' 单位':q.started_at?'未知':'尚未调用')));
    for(const v of q.reviews)n.append(element('p','v'+v.revision+' '+v.actor+' · '+v.label+' · '+v.judgment+' · '+v.evidence));
    if(q.state==='queued') n.append(action('运行请求',()=>mutate('/requests/'+q.request_id+'/run')));
    if(q.state==='ready'&&q.kind==='shadow'){
      const f=element('form','');
      for(const [name, choices] of [['label',['refund','close','manual']],['judgment',['candidate-error','reference-correction','confirmed']],['risk',['normal','high']]]){
        const select=element('select','');select.name=name;select.setAttribute('aria-label',name);
        for(const v of choices)select.append(element('option',v));f.append(select);
      }
      const evidence=element('input','');evidence.name='evidence';evidence.required=true;evidence.placeholder='复核证据';evidence.setAttribute('aria-label','复核证据');
      f.append(evidence,element('button','保存复核'));f.onsubmit=async e=>{e.preventDefault();try{await mutate('/review',{...Object.fromEntries(new FormData(f)),request_id:q.request_id,revision:q.reviews.length});}catch(err){status(err.message);}};n.append(f);
    }
    el('requests').append(n);
  }
}
el('connect').onsubmit=async e=>{e.preventDefault();token=new FormData(e.target).get('token');current='';el('detail').hidden=true;el('runs').replaceChildren();try{await reload();status('工作区已连接。');}catch(err){status(err.message);}};
el('create').onsubmit=async e=>{e.preventDefault();const f=new FormData(e.target), data=Object.fromEntries(f);data.fields=f.getAll('fields');for(const k of ['input_rate','output_rate','budget_milli'])data[k]=Number(data[k]);try{current=(await api('',data)).rollout;await reload();status('授权已创建。');}catch(err){status(err.message);}};
