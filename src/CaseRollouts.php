<?php

declare(strict_types=1);

namespace AgentAutomation;

final class CaseRollouts
{
    public const LABELS = ['refund', 'close', 'manual'];
    public const FIELDS = ['category', 'amount_minor', 'risk'];

    public function __construct(private CaseStore $store, private CaseEvaluations $evaluations) {}

    public function create(Scope $scope, mixed $key, array $input): array
    {
        $scope->require('admin');
        return $this->store->change($scope, $key, 'authorize-model-rollout', '', $input, function () use ($scope, $input) {
            $evaluation = CaseDecisions::idField($input['evaluation'] ?? null, 'evaluation');
            $offline = $this->evaluations->report($scope, $evaluation);
            if ($offline['state'] !== 'complete') {
                throw Problem::conflict('Complete the offline evaluation before freezing its samples.');
            }
            $plan = $offline['plan'];
            $fields = $input['fields'] ?? null;
            $backend = $input['backend'] ?? '';
            if (!is_array($fields) || !array_is_list($fields) || !$fields || array_diff($fields, self::FIELDS) ||
                !in_array($backend, ['local', 'replay'], true)) {
                throw Problem::invalid('Choose an installed backend and an explicit set of allowed fields.');
            }
            $model = $backend === 'replay' ? CaseEvaluationSamples::MODEL : getenv('AUTOMATION_CASE_MODEL_NAME');
            if (!$model || ($backend === 'local' && !getenv('AUTOMATION_CASE_MODEL_URL'))) {
                throw Problem::invalid('The local provider and model must be configured on the server.');
            }
            $config = [
                'backend_digest' => hash('sha256', (string)getenv('AUTOMATION_CASE_MODEL_URL')),
                'model' => $model, 'backend' => $backend, 'purpose' => Values::text($input['purpose'] ?? null, 'purpose', 180),
                'fields' => array_values(array_unique($fields)), 'baseline' => $plan['baseline'], 'candidate' => $plan['candidate'],
                'dataset' => $plan['dataset'], 'dataset_digest' => $plan['dataset_digest'], 'offline_eligible' => $offline['decision']['eligible'],
                'input_rate' => Values::number($input['input_rate'] ?? null, 'input rate', 0, 100000),
                'output_rate' => Values::number($input['output_rate'] ?? null, 'output rate', 0, 100000),
                'budget_milli' => Values::number($input['budget_milli'] ?? null, 'budget in milli-units', 1, 2000000000),
            ];
            $keys = $scope->keys();
            $id = CaseStore::id();
            $this->store->db->exec('INSERT INTO case_model_rollouts(tenant,environment,rollout,case_type,evaluation,config,cohort)
                VALUES(?,?,?,?,?,?,JSON_ARRAY())', [...$keys, $id, $plan['case_type'], $evaluation, Values::json($config)]);
            $dataset = $this->evaluations->dataset($scope, $plan['dataset']);
            $base = $this->store->templates->get($scope, $plan['case_type'], $plan['baseline'])['definition'];
            $candidate = $this->store->templates->get($scope, $plan['case_type'], $plan['candidate'])['definition'];
            foreach ($dataset['definition']['samples'] as $sample) {
                $recorded = CaseEvaluationSamples::replay($sample, $base);
                $recorded['candidate_replay'] = CaseEvaluationSamples::replay($sample, $candidate)['decision'];
                $data = array_intersect_key($sample['input'] + ['risk' => $sample['risk']], array_flip($config['fields']));
                $this->insertRequest($scope, $id, 'shadow', $sample['id'], $data, $sample['risk'], $sample['expected'], $recorded);
            }
            $this->insertRequest($scope, $id, 'probe', 'synthetic-probe', array_intersect_key(
                ['category' => 'billing', 'amount_minor' => 0, 'risk' => 'normal'], array_flip($fields)), 'normal', null, ['candidate_replay' => 'manual']);
            $this->store->db->audit($scope, 'model-authorization', $id, $config);
            return ['rollout' => $id];
        });
    }

    private function insertRequest(Scope $scope, string $id, string $kind, string $item, array $data, string $risk, ?string $expected, array $baseline): void
    {
        $this->store->db->exec('INSERT INTO case_model_requests(tenant,environment,rollout,request_id,kind,item,input_data,risk,expected_label,baseline)
            VALUES(?,?,?,?,?,?,?,?,?,?)', [...$scope->keys(), $id, CaseStore::id(), $kind, $item, Values::json($data), $risk, $expected, Values::json($baseline)]);
    }

    public function list(Scope $scope): array
    {
        $scope->require('operator','approver','author');
        return $this->store->db->all('SELECT rollout,case_type,stage,authorized,revision,evaluation,created_at FROM case_model_rollouts
            WHERE tenant=? AND environment=? ORDER BY created_at DESC LIMIT 100', $scope->keys());
    }

    public function load(Scope $scope, string $id, bool $lock = false): array
    {
        $scope->require('operator','approver','author');
        $r = $this->store->db->one('SELECT * FROM case_model_rollouts WHERE tenant=? AND environment=? AND rollout=?'.($lock?' FOR UPDATE':''),
            [...$scope->keys(), $id]) ?? throw Problem::missing();
        $r['config'] = Values::decode($r['config']);
        $r['cohort'] = Values::decode($r['cohort']);
        return $r;
    }

    public function report(Scope $scope, string $id): array
    {
        $r = $this->load($scope, $id);
        $keys = [...$scope->keys(), $id];
        $rows = $this->store->db->all('SELECT request_id,kind,item,state,expected_label,risk,baseline,result,meter,cost_milli,reserve_milli,started_at
            FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=? ORDER BY kind,item', $keys);
        $reviews = [];
        foreach ($this->store->db->all('SELECT request_id,revision,label,judgment,evidence,risk,actor FROM case_model_reviews
            WHERE tenant=? AND environment=? AND rollout=? ORDER BY request_id,revision', $keys) as $review) {
            $reviews[$review['request_id']][] = $review;
        }
        $counts = ['total'=>0,'scored'=>0,'correct'=>0,'unreviewed'=>0,'cost_milli'=>0,'unknown'=>0,'reserved_milli'=>0];
        foreach ($rows as &$row) {
            foreach (['baseline','result','meter'] as $field) {
                $row[$field] = $row[$field] === null ? null : Values::decode($row[$field]);
            }
            $row['reviews'] = $reviews[$row['request_id']] ?? [];
            $row['reference'] = $row['reviews'] ? $row['reviews'][array_key_last($row['reviews'])]['label'] : $row['expected_label'];
            $counts['cost_milli'] += $row['cost_milli'] ?? 0;
            $counts['reserved_milli'] += $row['reserve_milli'];
            if ($row['meter'] === null && $row['started_at'] !== null) {$counts['unknown']++;}
            if ($row['kind'] !== 'shadow') {continue;}
            $counts['total']++;
            if ($row['state'] !== 'ready') {continue;}
            $counts['scored']++;
            $suggestion = $row['result']['decision'];
            $counts['correct'] += (int) ($suggestion === $row['reference']);
            if (!$row['reviews'] && ($suggestion !== $row['reference'] || $suggestion !== $row['baseline']['decision'])) {$counts['unreviewed']++;}
        }
        unset($row);
        $r['requests'] = $rows;
        $r['summary'] = $counts;
        $r['handoffs'] = $this->store->db->all('SELECT request_id,reason,transferred_by,accepted_by,accepted_at FROM case_model_handoffs WHERE tenant=? AND environment=? AND rollout=?', $keys);
        $r['routes'] = $this->store->db->all('SELECT case_id,branch,template_revision FROM case_model_routes WHERE tenant=? AND environment=? AND rollout=? ORDER BY case_id', $keys);
        return $r;
    }

    public function review(Scope $scope, mixed $key, string $id, array $in): array
    {
        $scope->require('approver');
        return $this->store->change($scope,$key,'calibrate-model',$id,$in,function() use($scope,$id,$in) {
            $this->load($scope,$id,true);
            $params = [...$scope->keys(),$id,CaseDecisions::idField($in['request_id'] ?? null,'request')];
            $q=$this->store->db->one("SELECT result,expected_label FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=? AND request_id=? AND kind='shadow' AND state='ready'",$params) ?? throw Problem::missing();
            $decision = Values::decode($q['result'])['decision'];
            $judgment=$in['judgment']??''; $label=$in['label']??''; $risk=$in['risk']??'';
            if (!in_array($label,self::LABELS,true) || !in_array($risk,['normal','high'],true) ||
                !in_array($judgment,['candidate-error','reference-correction','confirmed'],true) ||
                ($judgment==='candidate-error' && $label===$decision) || ($judgment==='reference-correction' && $label===$q['expected_label'])) {
                throw Problem::invalid('Choose a compatible decision, review reason and risk.');
            }
            $old=$this->store->db->one('SELECT COALESCE(MAX(revision),0) AS n FROM case_model_reviews WHERE tenant=? AND environment=? AND rollout=? AND request_id=?',$params);
            $expected=Values::number($in['revision']??null,'label revision',0,100000);
            if ($expected!==(int)$old['n']) {throw Problem::conflict('The label revision changed.');}
            $this->store->db->exec('INSERT INTO case_model_reviews VALUES(?,?,?,?,?,?,?,?,?,?)',[...$params,$expected+1,$label,$judgment,Values::text($in['evidence']??null,'evidence',400),$risk,$scope->actor]);
            return ['revision'=>$expected+1,'label'=>$label];
        });
    }

    public function stage(Scope $scope, mixed $key, string $id, string $action, array $in): array
    {
        $scope->require($action === 'stop' ? 'operator' : 'admin');
        return $this->store->change($scope,$key,'model-'.$action,$id,$in,function() use($scope,$id,$action,$in){
            $this->store->db->one('SELECT tenant FROM tenants WHERE tenant=? FOR UPDATE',[$scope->tenant]);
            $r=$this->load($scope,$id,true);$keys=[...$scope->keys(),$id];
            if ($r['revision']!==($in['revision']??null)){throw Problem::conflict('Reload the rollout revision.');}
            if ($action==='canary') {
                $report=$this->report($scope,$id);$totals=$report['summary'];
                $probe=array_filter($report['requests'],static fn($v)=>$v['kind']==='probe' && $v['state']==='ready');
                if (!$r['authorized']||$r['stage']!=='shadow'||!$probe||!$r['config']['offline_eligible']||$totals['total']!==$totals['scored']||$totals['unreviewed']||$totals['unknown']){
                    throw Problem::conflict('Complete and review offline, probe, shadow and usage evidence.');
                }
                $current=$this->store->templates->get($scope,$r['case_type']);
                if ($current['case_type_rev']!==$r['config']['baseline']){throw Problem::conflict('Baseline template changed.');}
                $cohort=$in['cohort']??null;
                $samples=array_column(array_filter($report['requests'],static fn($q)=>$q['kind']==='shadow'),'item');
                if (!is_array($cohort)||!array_is_list($cohort)||!$cohort||count($cohort)>=count($samples)||array_diff($cohort,$samples)||count(array_unique($cohort))!==count($cohort)){throw Problem::invalid('Select a proper subset of the frozen sample IDs.');}
                if($this->store->db->one("SELECT 1 FROM case_model_rollouts WHERE tenant=? AND environment=? AND case_type=? AND stage='canary'",[...$scope->keys(),$r['case_type']])){throw Problem::conflict('Another canary uses this case type.');}
                $this->store->db->exec("UPDATE case_model_rollouts SET stage='canary',cohort=?,revision=revision+1 WHERE tenant=? AND environment=? AND rollout=?",[Values::json($cohort),...$keys]);
            } elseif(in_array($action,['stop','revoke'],true)) {
                foreach ($this->store->db->all("SELECT t.case_id FROM case_model_routes t
                    WHERE t.tenant=? AND t.environment=? AND t.rollout=? AND t.branch='candidate'
                    AND NOT EXISTS (SELECT 1 FROM case_model_requests q WHERE q.tenant=t.tenant AND q.environment=t.environment
                      AND q.rollout=t.rollout AND q.kind='canary' AND q.item=t.case_id)", $keys) as $route) {
                    $this->insertRequest($scope,$id,'canary',$route['case_id'],[],'high',null,[]);
                }
                $this->store->db->exec("UPDATE case_model_rollouts SET stage='stopped',authorized=IF(?,0,authorized),revision=revision+1 WHERE tenant=? AND environment=? AND rollout=?",[(int)($action==='revoke'),...$keys]);
                foreach($this->store->db->all("SELECT request_id FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=? AND (state IN ('queued','sending') OR kind='canary')",$keys) as $q){
                    $this->handoff($scope,$id,$q['request_id'],$action);
                }
                $this->store->db->exec("UPDATE case_model_requests SET state='manual' WHERE tenant=? AND environment=? AND rollout=? AND state IN ('queued','sending')",$keys);
            } else {throw Problem::missing();}
            $this->store->db->audit($scope,'model-'.$action,$id,['revision'=>$r['revision']+1]);
            return ['revision'=>$r['revision']+1];
        });
    }

    public function handoff(Scope $scope,string $id,string $request,string $reason): void
    {
        $this->store->db->exec('INSERT INTO case_model_handoffs(tenant,environment,rollout,request_id,reason,transferred_by) VALUES(?,?,?,?,?,?)
            ON DUPLICATE KEY UPDATE reason=case_model_handoffs.reason',[...$scope->keys(),$id,$request,$reason,$scope->actor]);
    }

    public function accept(Scope $scope,mixed $key,string $id,string $request): array
    {
        $scope->require('operator','approver');
        return $this->store->change($scope,$key,'accept-model-handoff',$id,[$request],function() use($scope,$id,$request){
            $params=[...$scope->keys(),$id,$request];
            $h=$this->store->db->one('SELECT * FROM case_model_handoffs WHERE tenant=? AND environment=? AND rollout=? AND request_id=? FOR UPDATE',$params)??throw Problem::missing();
            if($h['accepted_by']!==null && $h['accepted_by']!==$scope->actor){throw Problem::conflict('Another owner accepted the handoff.');}
            $this->store->db->exec('UPDATE case_model_handoffs SET accepted_by=?,accepted_at=COALESCE(accepted_at,UTC_TIMESTAMP(6)) WHERE tenant=? AND environment=? AND rollout=? AND request_id=?',[$scope->actor,...$params]);
            return ['request_id'=>$request,'accepted_by'=>$scope->actor];
        });
    }

    public function routing(Scope $scope,array $reference): ?array
    {
        if($reference['source']!=='after-sales'){return null;}
        $r=$this->store->db->one("SELECT rollout,config,cohort FROM case_model_rollouts WHERE tenant=? AND environment=? AND case_type=? AND stage='canary' AND authorized=1 FOR SHARE",[...$scope->keys(),$reference['case_type']]);
        if(!$r){return null;}
        $config=Values::decode($r['config']);
        $candidate=in_array($reference['external_ref'],Values::decode($r['cohort']),true);
        return ['rollout'=>$r['rollout'],'branch'=>$candidate?'candidate':'baseline','revision'=>$config[$candidate?'candidate':'baseline']];
    }

    public function recordRouting(Scope $scope,string $case,array $route): void
    {
        $this->store->db->exec('INSERT INTO case_model_routes VALUES(?,?,?,?,?,?)',[...$scope->keys(),$route['rollout'],$case,$route['branch'],$route['revision']]);
    }

    public function queueCase(Scope $scope,mixed $key,string $id,string $case,CaseEvidence $evidence): array
    {
        $scope->require('operator','approver');
        return $this->store->change($scope,$key,'queue-model-case',$id,[$case],function()use($scope,$id,$case,$evidence){
            $r=$this->load($scope,$id,true);
            if(!$r['authorized']||$r['stage']!=='canary'){throw Problem::conflict('Candidate is stopped.');}
            $row=$this->store->record($scope,$case,true);
            $people=$this->store->template($scope,$row)['people'];
            if ($scope->role!=='admin' && !in_array($scope->actor,array_merge(...array_values($people)),true)) {throw Problem::denied();}
            if(!$this->store->db->one("SELECT 1 FROM case_model_routes WHERE tenant=? AND environment=? AND rollout=? AND case_id=? AND branch='candidate'",[...$scope->keys(),$id,$case])){throw Problem::denied();}
            $materials=$evidence->materials($scope,$row,'classify');$data=[];
            foreach($materials as $m){if($m['kind']==='customer-summary' && in_array($m['fields']['issue_code']??null,CaseTemplates::CATEGORIES,true)){$data['category']=$m['fields']['issue_code'];}}
            if(!$data){throw Problem::conflict('A verified customer category is required.');}
            $data=array_intersect_key($data,array_flip($r['config']['fields']));
            $params=[...$scope->keys(),$id,$case];
            if(!$this->store->db->one("SELECT 1 FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=? AND kind='canary' AND item=?",$params)){
                $this->insertRequest($scope,$id,'canary',$case,$data,'high',null,['candidate_replay'=>'manual','evidence_rev'=>$row['evidence_rev'],'round'=>$row['case_round']]);
            }
            return $this->store->db->one("SELECT request_id FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=? AND kind='canary' AND item=?",$params);
        });
    }
}
