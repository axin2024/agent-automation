<?php
declare(strict_types=1);

use AgentAutomation\Application;
use AgentAutomation\CaseEvaluationSamples;
use AgentAutomation\Db;
use AgentAutomation\Values;

$mode=$argv[1]??'verify';
require ($mode==='seed' ? getenv('V4_SOURCE') : dirname(__DIR__)) . '/bootstrap.php';
require __DIR__.'/case-fixtures.php';
$db=Db::connect();
caseCheck(str_starts_with($db->one('SELECT DATABASE() AS d')['d'],'automation_test'),'disposable database');
$db->migrate();
$app=new Application($db);
$dir=getenv('MODEL_TEST_DIR');
if ($mode==='concurrent') {
    $args=Values::decode(stream_get_contents(STDIN));
    $scope=$app->access->identify('Bearer '.$args['token']);
    $app->caseModelCalls->step($scope,$args['id'],$args['request']);
    exit;
}
if ($mode==='resume') {
    $old=Values::decode(file_get_contents($dir.'/old.json'));
    $admin=$app->access->identify('Bearer '.$old['token']);
    $row=$app->cases->detail($admin,$old['case']);
    caseCheck($row['state']==='investigating' && $row['case_type_rev']===1 && $row['assignments'][0]['assignment_id']===$old['task'],'restored assignment and template');
    $operator=$app->access->identify('Bearer '.$old['operator']);
    $input=caseTask($app,$operator,$old['case'],'investigate','claim');
    $first=$app->caseAssignments->update($operator,$old['case'],'investigate','resume-original',$input);
    caseCheck($first==$app->caseAssignments->update($operator,$old['case'],'investigate','resume-original',$input),'resume original claim exactly once');
    caseCheck($app->cases->detail($admin,$old['case'])['assignments'][0]['assignee']==='investigator','original owner');
    echo "V4 restored case and original assignment resumed\n";exit;
}
$members=caseCredentials($app,'rollout-lab');
$admin=$members['supervisor']['scope'];$reviewer=$members['finance']['scope'];$operator=$members['investigator']['scope'];
$base=caseTemplate();
$app->caseTemplates->publish($admin,'returns',0,$base);
$app->cases->setIntake($admin,true);
if ($mode==='seed') {
    $case=caseIntake($app,$admin,'original-v4')['case_id'];
    $task=$app->cases->detail($admin,$case)['assignments'][0]['assignment_id'];
    file_put_contents($dir.'/old.json',Values::json(['token'=>$members['supervisor']['token'],'operator'=>$members['investigator']['token'],'case'=>$case,'task'=>$task]));exit;
}
$app->caseTemplates->publish($admin,'returns',1,array_replace($base,['refund_limit_minor'=>20000]),true);
$samples=[];
for($i=1;$i<=20;$i++) {
    $samples[]=['id'=>sprintf('order-%02d',$i),'category'=>'billing','expected'=>'refund','amount_minor'=>1000,'risk'=>$i<=2?'high':'normal',
        'required'=>['summary','order','payment'],'evidence'=>['summary'=>['kind'=>'customer-summary','status'=>'billing'],
            'order'=>['kind'=>'order','status'=>'delivered'],'payment'=>['kind'=>'payment-proof','status'=>'captured','ceiling_minor'=>20000],
            'ops'=>['kind'=>'operations-approval','status'=>'approved'],'finance'=>['kind'=>'finance-approval','status'=>'approved']],
        'approval'=>['operations'=>'approved','finance'=>'approved']];
}
$eval=$app->caseEvaluations;
$set=$eval->freeze($admin,'freeze',['name'=>'shadow-cases','origin'=>'synthetic','samples'=>$samples]);
$plan=['dataset'=>$set['dataset'],'case_type'=>'returns','baseline'=>1,'candidate'=>2,'model'=>CaseEvaluationSamples::MODEL,'minimum_accuracy_bp'=>9000,'minimum_high_risk'=>2,'max_units'=>40];
$preview=$eval->start($admin,'',$plan,true);
$eid=$eval->start($admin,'offline-start',$plan+['plan_digest'=>$preview['digest']],false)['evaluation'];
$eval->execute($admin,'offline-one',$eid,10);
caseCheck($eval->execute($admin,'offline-two',$eid,10)['decision']['eligible'],'offline evaluation eligible');
$roll=$app->caseRollouts;$calls=$app->caseModelCalls;
$authorize=function(string $key,string $backend='local',int $budget=100000)use($roll,$admin,$eid){
    return $roll->create($admin,$key,['evaluation'=>$eid,'backend'=>$backend,'purpose'=>'After-sales classification','fields'=>['category'],'input_rate'=>1,'output_rate'=>4,'budget_milli'=>$budget])['rollout'];
};
$requests=fn($id,$kind)=>array_values(array_filter($roll->report($admin,$id)['requests'],fn($r)=>$r['kind']===$kind));
$probe=fn($id)=>$requests($id,'probe')[0]['request_id'];
$fixtureUrl=getenv('AUTOMATION_CASE_MODEL_URL');
putenv('AUTOMATION_CASE_MODEL_URL='.getenv('TEST_REAL_MODEL_URL'));putenv('AUTOMATION_CASE_MODEL_NAME=qwen-local');
$real=$authorize('real-probe');
$reply=$calls->step($admin,$real,$probe($real));
caseCheck($reply['state']==='ready' && $reply['meter']['prompt_tokens']>0 && $reply['meter']['completion_tokens']>0 && $reply['result']['returned_model']==='qwen-local','real local backend: '.Values::json($reply));
echo 'AUA5-07 real llama.cpp '.Values::json($reply['meter']).PHP_EOL;
$roll->stage($admin,'real-stop',$real,'stop',['revision'=>1]);
putenv('AUTOMATION_CASE_MODEL_URL='.$fixtureUrl);putenv('AUTOMATION_CASE_MODEL_NAME=protocol-fixture');
$id=$authorize('case-rollout');$shadow=$requests($id,'shadow');
$outsider=caseCredentials($app,'other-team')['supervisor']['scope'];caseReject(404,fn()=>$roll->report($outsider,$id));
caseReject(403,fn()=>$roll->stage($operator,'bad',$id,'canary',['revision'=>1]));
$control=[];foreach(array_slice($shadow,0,4) as $q){$control[$q['request_id']]='close';}
$saveControl=function()use(&$control,$dir){file_put_contents($dir.'/control.json',Values::json($control));};
$saveControl();
$first=$calls->step($admin,$id,$probe($id));caseCheck($first['cost_milli']===3000,'1000 input and 500 output cost three units');
for($i=0;$i<20;$i++)caseCheck($calls->pump(),'worker handled frozen sample');
$report=$roll->report($admin,$id);
caseCheck($report['summary']['scored']===20 && $report['summary']['unreviewed']===4 && $report['summary']['correct']===16,'twenty paired suggestions / four disputes');
caseCheck($db->one('SELECT COUNT(*) AS n FROM case_dispatch')['n']===0 && $db->one('SELECT COUNT(*) AS n FROM case_connector_receipts')['n']===0,'shadow has no business writes');
caseReject(409,fn()=>$roll->stage($admin,'early-canary',$id,'canary',['revision'=>1,'cohort'=>['order-01','order-02']]));
foreach(array_slice($shadow,0,4) as $i=>$q){
    $roll->review($reviewer,'review-'.$i,$id,['revision'=>0,'request_id'=>$q['request_id'],'label'=>$i===3?'close':'refund','judgment'=>$i===3?'reference-correction':'candidate-error','evidence'=>'Checked archived decision '.$i,'risk'=>$q['risk']]);
}
$after=$roll->report($admin,$id);
caseCheck($after['summary']['correct']===17 && $after['summary']['unreviewed']===0 && $requests($id,'shadow')[3]['expected_label']==='refund','calibrated version retains original');
$roll->stage($admin,'open-canary',$id,'canary',['revision'=>1,'cohort'=>['order-01','order-02']]);
$cases=[];foreach($samples as $i=>$sample){
    $c=caseIntake($app,$admin,$sample['id']);$cases[]=$c['case_id'];$row=$app->cases->detail($admin,$c['case_id']);
    caseCheck($row['case_type_rev']===($i<2?2:1) && $row['model_route']['branch']===($i<2?'candidate':'baseline'),'pinned 2 of 20');
}
caseMaterial($app,$admin,$cases[0],'customer-summary','billing');
$req=$roll->queueCase($operator,'new-advice',$id,$cases[0],$app->caseEvidence)['request_id'];
$result=$calls->step($operator,$id,$req);
caseCheck(isset($result['result']['proposal_id']) && $db->one('SELECT COUNT(*) AS n FROM case_dispatch')['n']===0,'advisory proposal without dispatch');
caseCheck(!$app->caseDispatch->pump(),'no executable high-risk action');
$roll->stage($operator,'stop-canary',$id,'stop',['revision'=>2]);
$roll->accept($operator,'accept-advice',$id,$req);
$history=$roll->report($admin,$id);
caseCheck(count($history['handoffs'])===2 && $requests($id,'canary')[0]['result']!==$requests($id,'canary')[1]['result'],'both admitted cases handed off, original advice retained');
foreach(range(1,5) as $i)caseCheck(caseIntake($app,$admin,'after-stop-'.$i)['case_type_rev']===1,'rollback baseline');
$fault=$authorize('fault-campaign');$faultProbe=$probe($fault);$calls->step($admin,$fault,$faultProbe);
$pending=$requests($fault,'shadow');$late=$pending[0]['request_id'];$timeout=$pending[1]['request_id'];$revoked=$pending[2]['request_id'];
$race=$pending[3]['request_id'];$children=[];
for($i=0;$i<2;$i++){
    $p=proc_open([PHP_BINARY,__FILE__,'concurrent'],[0=>['pipe','r'],1=>STDOUT,2=>STDERR],$pipes);
    caseCheck(is_resource($p),'launch concurrent workers');
    fwrite($pipes[0],Values::json(['id'=>$fault,'request'=>$race,'token'=>$members['supervisor']['token']]));
    fclose($pipes[0]);$children[]=$p;
}
foreach($children as $p)caseCheck(proc_close($p)===0,'concurrent worker completed');
$control[$late]='unmetered';$control[$timeout]='timeout';$saveControl();
caseCheck($calls->step($admin,$fault,$late)['cost_milli']===null && $roll->report($admin,$fault)['summary']['unknown']===1,'unknown is distinct from zero');
$usage=['prompt_tokens'=>1000,'completion_tokens'=>500,'receipt'=>'reconciled-usage-1'];
foreach(['late-first','late-again'] as $key)caseCheck($calls->meter($admin,$key,$fault,$late,$usage)['cost_milli']===3000,'late meter settles once');
foreach(range(1,2) as $n)caseCheck($calls->step($admin,$fault,$timeout)['state']==='manual','ambiguous call transferred once');
$roll->stage($admin,'revoke-queue',$fault,'revoke',['revision'=>1]);
$calls->step($admin,$fault,$revoked);
$budget=$authorize('small-budget','replay',1);$budgetProbe=$probe($budget);
foreach(range(1,2) as $n)caseCheck($calls->step($admin,$budget,$budgetProbe)['state']==='manual','small budget transferred');
caseCheck(count($roll->report($admin,$budget)['handoffs'])===1,'unique budget task');
$received=array_map(fn($l)=>Values::decode($l),file($dir.'/receiver.jsonl',FILE_IGNORE_NEW_LINES|FILE_SKIP_EMPTY_LINES));
foreach($received as $body){$keys=array_keys($body);sort($keys);caseCheck($keys===['category','request_id'] && $body['category']==='billing','anonymous receiver fields');}
$received=array_count_values(array_column($received,'request_id'));
caseCheck(($received[$timeout]??0)===1 && ($received[$revoked]??0)===0 && ($received[$req]??0)===1 && ($received[$race]??0)===1,'call counts independently verified');
file_put_contents($dir.'/browser.json',Values::json(['id'=>$id,'reviewer'=>$members['finance']['token'],'operator'=>$members['investigator']['token']]));
echo "AUA5-01..08 PASS; 20 shadow / 4 disputed / 17 correct after review / 2 canary / 5 baseline / unique timeout and budget handoffs\n";
