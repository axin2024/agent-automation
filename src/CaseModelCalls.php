<?php

declare(strict_types=1);

namespace AgentAutomation;

final class CaseModelCalls
{
    public function __construct(private CaseStore $store, private CaseRollouts $rollouts) {}

    public function pump(): bool
    {
        $q = $this->store->db->one("SELECT q.tenant,q.environment,q.rollout,q.request_id
            FROM case_model_requests q JOIN case_model_rollouts r USING (tenant,environment,rollout)
            WHERE r.authorized=1 AND r.stage<>'stopped' AND
              (q.state='sending' AND q.started_at < UTC_TIMESTAMP(6)-INTERVAL 45 SECOND OR
               q.state='queued' AND (q.kind='probe' OR EXISTS (
                 SELECT 1 FROM case_model_requests p WHERE p.tenant=q.tenant AND p.environment=q.environment
                 AND p.rollout=q.rollout AND p.kind='probe' AND p.state='ready')))
            ORDER BY r.created_at,q.kind,q.item LIMIT 1");
        if (!$q) { return false; }
        $this->step(new Scope($q['tenant'], $q['environment'], 'case-worker', 'admin'), $q['rollout'], $q['request_id']);
        return true;
    }

    public function step(Scope $scope, string $id, string $request): array
    {
        $scope->require('author','operator','approver');
        $params=[...$scope->keys(),$id,$request];
        // Reserve durably before contacting a provider. A lost response never causes a second charge by retry.
        $send=$this->store->db->transaction(function()use($scope,$id,$request,$params){
            $r=$this->rollouts->load($scope,$id,true);
            $q=$this->request($params);
            if($q['state']==='sending' && strtotime($q['started_at'].' UTC') < time()-45){
                $this->manual($scope,$id,$request,'response-unknown');
                return false;
            }
            if($q['state']!=='queued'){return false;}
            if(!$r['authorized']||$r['stage']==='stopped'){$this->manual($scope,$id,$request,'authorization-stopped');return false;}
            if($q['kind']!=='probe' && !$this->store->db->one("SELECT 1 FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=? AND kind='probe' AND state='ready'",[...$scope->keys(),$id])){
                throw Problem::conflict('Run the approved synthetic probe first.');
            }
            $cfg=$r['config'];
            $totals=$this->store->db->one('SELECT COALESCE(SUM(COALESCE(cost_milli,0)+reserve_milli),0) AS used FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=?',[...$scope->keys(),$id]);
            $reserve=$cfg['backend']==='replay'?1000*$cfg['input_rate']+500*$cfg['output_rate']:
                (strlen(Values::json($this->payload($r,$q)))+256)*$cfg['input_rate']+64*$cfg['output_rate'];
            if($totals['used']+$reserve>$cfg['budget_milli']){
                $this->manual($scope,$id,$request,'budget-exhausted');return false;
            }
            $this->store->db->exec("UPDATE case_model_requests SET state='sending',reserve_milli=?,started_at=UTC_TIMESTAMP(6) WHERE tenant=? AND environment=? AND rollout=? AND request_id=?",[$reserve,...$params]);
            return true;
        });
        if($send){
            $this->store->db->transaction(function()use($scope,$id,$request,$params){
                // Revocation and network dispatch share this lock, including the last authorization check.
                $r=$this->rollouts->load($scope,$id,true);$q=$this->request($params);
                if($q['state']!=='sending'){return;}
                if(!$r['authorized']||$r['stage']==='stopped'){
                    $this->manual($scope,$id,$request,'authorization-stopped');return;
                }
                if ($q['kind']==='canary') {
                    $row=$this->store->record($scope,$q['item'],true);
                    if ($row['case_round']!==$q['baseline']['round'] || $row['evidence_rev']!==$q['baseline']['evidence_rev'] || $row['state']==='closed') {
                        $this->manual($scope,$id,$request,'case-changed');
                        $this->releaseReserve($params);
                        return;
                    }
                }
                $cfg=$r['config'];
                if($cfg['backend']==='replay'){
                    $response=['model'=>$cfg['model'],'choices'=>[['message'=>['content'=>Values::json(['decision'=>$q['baseline']['candidate_replay']])]]],'usage'=>['prompt_tokens'=>1000,'completion_tokens'=>500]];
                }else{
                    if($cfg['model']!==getenv('AUTOMATION_CASE_MODEL_NAME') ||
                        !hash_equals($cfg['backend_digest'],hash('sha256',(string)getenv('AUTOMATION_CASE_MODEL_URL')))){
                        $this->manual($scope,$id,$request,'backend-changed');$this->releaseReserve($params);return;
                    }
                    $http=ModelHttp::request((string)getenv('AUTOMATION_CASE_MODEL_URL'),$this->payload($r,$q),'',true);
                    if($http['state']!=='complete'){$this->manual($scope,$id,$request,$http['failure']);return;}
                    $response=json_decode($http['body'],true);
                }
                $usage=$response['usage']??null;
                if(is_array($usage)&&$this->validMeter($usage)){
                    $this->saveMeter($params,$cfg,$usage,$cfg['backend']==='replay'?'simulation':'provider');
                }
                $content=$response['choices'][0]['message']['content']??null;
                $answer=is_string($content)?json_decode($content,true):null;
                if(!is_array($answer)||!in_array($answer['decision']??null,CaseRollouts::LABELS,true)){
                    $this->manual($scope,$id,$request,'invalid-decision');return;
                }
                $result=['decision'=>$answer['decision'],'model'=>$cfg['model'],'returned_model'=>$response['model']??null,
                    'input_sha256'=>Values::digest($q['input_data']),'mode'=>$cfg['backend'],'recorded_tool_receipt'=>$q['baseline']['receipt']??null];
                if($q['kind']==='canary'){
                    $case=$this->store->record($scope,$q['item'],true);
                    if($case['case_round']!==$q['baseline']['round'] || $case['evidence_rev']!==$q['baseline']['evidence_rev'] || $case['state']==='closed'){
                        $this->manual($scope,$id,$request,'case-changed');return;
                    }
                    $proposal=CaseStore::id();$result['proposal_id']=$proposal;
                    $this->store->db->exec("INSERT INTO case_proposals(tenant,environment,case_id,case_round,proposal_id,evidence_rev,assistant_role,state,suggestion,actor)
                        VALUES(?,?,?,?,?,?,'recommend','ready',?,?)",[...$scope->keys(),$q['item'],$case['case_round'],$proposal,$case['evidence_rev'],
                        Values::json(['label'=>$answer['decision'],'citations'=>[],'rollout'=>$id,'request_id'=>$request,'mode'=>'advisory']),$scope->actor]);
                    $this->store->event($scope,'model-recommendation',$q['item'],['request_id'=>$request,'proposal_id'=>$proposal]);
                }
                $this->store->db->exec("UPDATE case_model_requests SET state='ready',result=? WHERE tenant=? AND environment=? AND rollout=? AND request_id=?",[Values::json($result),...$params]);
                if(!is_array($usage)||!$this->validMeter($usage)){$this->rollouts->handoff($scope,$id,$request,'usage-unknown');}
            });
        }
        $q=$this->request($params,false);
        return ['request_id'=>$request,'state'=>$q['state'],'result'=>$q['result'],'meter'=>$q['meter'],'cost_milli'=>$q['cost_milli']];
    }

    private function request(array $params,bool $lock=true): array
    {
        $q=$this->store->db->one('SELECT * FROM case_model_requests WHERE tenant=? AND environment=? AND rollout=? AND request_id=?'.($lock?' FOR UPDATE':''),$params)??throw Problem::missing();
        foreach(['input_data','baseline','result','meter'] as $field){$q[$field]=$q[$field]===null?null:Values::decode($q[$field]);}
        return $q;
    }

    private function payload(array $r,array $q): array
    {
        $data=array_intersect_key($q['input_data'],array_flip($r['config']['fields']));
        return ['model'=>$r['config']['model'],'temperature'=>0,'max_tokens'=>64,'stream'=>false,
            'messages'=>[['role'=>'system','content'=>'Classify an after-sales request as refund, close or manual. Return JSON with one decision.'],
                ['role'=>'user','content'=>Values::json(['request_id'=>$q['request_id']]+$data)]],
            'response_format'=>['type'=>'json_schema','json_schema'=>['name'=>'after_sales_decision','strict'=>true,'schema'=>[
                'type'=>'object','properties'=>['decision'=>['type'=>'string','enum'=>CaseRollouts::LABELS]],'required'=>['decision'],'additionalProperties'=>false]]]];
    }

    private function manual(Scope $scope,string $id,string $request,string $reason): void
    {
        $this->store->db->exec("UPDATE case_model_requests SET state='manual' WHERE tenant=? AND environment=? AND rollout=? AND request_id=?",[...$scope->keys(),$id,$request]);
        $this->rollouts->handoff($scope,$id,$request,$reason);
    }

    private function releaseReserve(array $params): void
    {
        $this->store->db->exec('UPDATE case_model_requests SET reserve_milli=0,started_at=NULL WHERE tenant=? AND environment=? AND rollout=? AND request_id=?',$params);
    }

    private function validMeter(array $v): bool
    {
        foreach(['prompt_tokens','completion_tokens'] as $k){
            if(!isset($v[$k])||!is_int($v[$k])||$v[$k]<0||$v[$k]>10000000){return false;}
        }
        return true;
    }

    private function saveMeter(array $params,array $cfg,array $usage,string $origin): void
    {
        $meter=['prompt_tokens'=>$usage['prompt_tokens'],'completion_tokens'=>$usage['completion_tokens'],'origin'=>$origin,'input_rate'=>$cfg['input_rate'],'output_rate'=>$cfg['output_rate']];
        $total=$usage['prompt_tokens']*$cfg['input_rate']+$usage['completion_tokens']*$cfg['output_rate'];
        $this->store->db->exec('UPDATE case_model_requests SET meter=?,cost_milli=?,reserve_milli=0 WHERE tenant=? AND environment=? AND rollout=? AND request_id=?',[Values::json($meter),$total,...$params]);
    }

    public function meter(Scope $scope,mixed $key,string $id,string $request,array $in): array
    {
        $scope->require('admin');
        return $this->store->change($scope,$key,'model-meter-late',$id,[$request,$in],function()use($scope,$id,$request,$in){
            $r=$this->rollouts->load($scope,$id,true);$params=[...$scope->keys(),$id,$request];$q=$this->request($params);
            $receipt=Values::text($in['receipt']??null,'meter receipt',200);
            if(!$this->validMeter($in)||$q['started_at']===null){throw Problem::invalid('A dispatched request with measured usage is required.');}
            if($q['meter']!==null){
                if($q['meter']['prompt_tokens']!==$in['prompt_tokens'] || $q['meter']['completion_tokens']!==$in['completion_tokens']){throw Problem::conflict('Meter is already settled.');}
            }else{
                $this->saveMeter($params,$r['config'],$in,'provider-receipt');
                $this->store->db->audit($scope,'model-meter-settled',$request,['receipt'=>$receipt]);
            }
            return ['request_id'=>$request,'cost_milli'=>$this->request($params)['cost_milli']];
        });
    }
}
