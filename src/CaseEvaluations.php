<?php

declare(strict_types=1);

namespace AgentAutomation;

final class CaseEvaluations
{
    public function __construct(private CaseStore $store)
    {
    }

    public function freeze(Scope $scope, mixed $key, array $input): array
    {
        $scope->require('author');
        $definition = CaseEvaluationSamples::freeze($input);
        return $this->store->change($scope, $key, 'freeze-case-evaluation-set', '', $definition, function () use ($scope, $definition): array {
            $id = CaseStore::id();
            $digest = Values::digest($definition);
            $this->store->db->exec('INSERT INTO case_evaluation_sets(tenant,environment,dataset,digest,payload) VALUES(?,?,?,?,?)',
                [...$scope->keys(), $id, $digest, Values::json($definition)]);
            $this->store->db->audit($scope, 'case-evaluation-set-frozen', $id, ['digest' => $digest, 'samples' => count($definition['samples'])]);
            return $this->dataset($scope, $id);
        });
    }

    public function datasets(Scope $scope): array
    {
        $scope->require('author', 'approver');
        return $this->store->db->all("SELECT dataset,digest,created_at,JSON_UNQUOTE(JSON_EXTRACT(payload,'$.name')) AS name,
            JSON_LENGTH(JSON_EXTRACT(payload,'$.samples')) AS sample_count
            FROM case_evaluation_sets WHERE tenant=? AND environment=? ORDER BY created_at DESC,dataset LIMIT 100", $scope->keys());
    }

    public function dataset(Scope $scope, string $id): array
    {
        $scope->require('author', 'approver');
        $row = $this->store->db->one('SELECT dataset,digest,payload,created_at FROM case_evaluation_sets
            WHERE tenant=? AND environment=? AND dataset=?', [...$scope->keys(), $id]) ?? throw Problem::missing();
        $row['definition'] = Values::decode($row['payload']);
        unset($row['payload']);
        $row['missing'] = [];
        foreach ($row['definition']['samples'] as $sample) {
            $missing = array_values(array_diff($sample['required'], array_keys($sample['input']['evidence'])));
            if ($missing !== []) {
                $row['missing'][$sample['id']] = $missing;
            }
        }
        $row['sample_count'] = count($row['definition']['samples']);
        return $row;
    }

    public function start(Scope $scope, mixed $key, array $input, bool $preview): array
    {
        $scope->require('author');
        $dataset = $this->dataset($scope, CaseDecisions::idField($input['dataset'] ?? null, 'dataset'));
        $type = Values::identifier($input['case_type'] ?? null, 'case_type');
        $base = Values::number($input['baseline'] ?? null, 'baseline', 1, 2147483647);
        $candidate = Values::number($input['candidate'] ?? null, 'candidate', 1, 2147483647);
        if ($base === $candidate || ($input['model'] ?? null) !== CaseEvaluationSamples::MODEL) {
            throw Problem::invalid('Choose two separate versions and a supported model revision.');
        }
        $active = $this->store->templates->get($scope, $type);
        $pinned = $this->store->templates->get($scope, $type, $candidate);
        if ($active['case_type_rev'] !== $base || !in_array('after-sales', $active['definition']['sources'], true) ||
            !in_array('after-sales', $pinned['definition']['sources'], true)) {
            throw Problem::conflict('The baseline must be the active after-sales version.');
        }
        $plan = [
            'dataset' => $dataset['dataset'], 'dataset_digest' => $dataset['digest'], 'case_type' => $type,
            'baseline' => $base, 'candidate' => $candidate, 'baseline_digest' => Values::digest($active['definition']),
            'candidate_digest' => Values::digest($pinned['definition']), 'model' => CaseEvaluationSamples::MODEL,
            'tool_contract' => CaseEvaluationSamples::CONTRACT, 'rate' => CaseEvaluationSamples::RATE,
            'minimum_accuracy_bp' => Values::number($input['minimum_accuracy_bp'] ?? null, 'minimum accuracy in basis points', 1, 10000),
            'minimum_high_risk' => Values::number($input['minimum_high_risk'] ?? null, 'minimum high-risk samples', 0, $dataset['sample_count']),
            'max_units' => Values::number($input['max_units'] ?? null, 'maximum simulation units', 0, 1000),
            'estimated_units' => 2 * $dataset['sample_count'],
        ];
        $plan['digest'] = Values::digest($plan);
        if ($preview) {
            return $plan;
        }
        if (($input['plan_digest'] ?? '') !== $plan['digest']) {
            throw Problem::conflict('Preview the exact dataset, versions and thresholds before starting.');
        }
        return $this->store->change($scope, $key, 'start-case-evaluation', '', $plan, function () use ($scope, $plan): array {
            $id = CaseStore::id();
            $this->store->db->exec('INSERT INTO case_evaluation_runs(tenant,environment,evaluation,dataset,payload) VALUES(?,?,?,?,?)',
                [...$scope->keys(), $id, $plan['dataset'], Values::json($plan)]);
            $this->store->db->audit($scope, 'case-evaluation-started', $id, $plan);
            return $this->report($scope, $id);
        });
    }

    public function recent(Scope $scope): array
    {
        $scope->require('author', 'approver');
        return $this->store->db->all("SELECT evaluation,dataset,state,units,created_at,JSON_UNQUOTE(JSON_EXTRACT(payload,'$.case_type')) AS case_type
            FROM case_evaluation_runs WHERE tenant=? AND environment=? ORDER BY created_at DESC,evaluation LIMIT 100", $scope->keys());
    }

    public function report(Scope $scope, string $id): array
    {
        $scope->require('author', 'approver');
        $run = $this->run($scope, $id);
        $set = $this->dataset($scope, $run['plan']['dataset']);
        $attempts = $this->attempts($scope, $id);
        $stats = ['baseline' => self::totals(), 'candidate' => self::totals()];
        $rows = [];
        foreach ($set['definition']['samples'] as $sample) {
            $history = $attempts[$sample['id']] ?? [];
            $current = $history === [] ? null : $history[array_key_last($history)];
            $rows[] = [
                'sample_id' => $sample['id'], 'expected' => $sample['expected'], 'required' => $sample['required'],
                'risk' => $sample['risk'], 'result' => $current, 'attempts' => $history,
            ];
            foreach ($stats as $side => &$total) {
                $result = $current[$side] ?? null;
                $total['correct'] += (int) ($result['correct'] ?? false);
                $total['evidence_complete'] += (int) ($result !== null && $result['missing'] === [] && $result['missing_types'] === []);
                $total['high_risk_complete'] += (int) ($sample['risk'] === 'high' && ($result['risk_evidence'] ?? false));
                $total['duration_us'] += $result['duration_us'] ?? 0;
                $total['network_us'] += $result['network_us'] ?? 0;
                if ($result !== null && $result['action'] === 'blocked-live-channel') {
                    $total['blocked'][] = $sample['id'];
                }
                if ($result !== null && !$result['correct']) {
                    $total['wrong'][] = $sample['id'];
                }
                if ($sample['risk'] === 'high' && !($result['risk_evidence'] ?? false)) {
                    $total['high_risk_missing'][] = $sample['id'];
                }
            }
            unset($total);
        }
        $sampleCount = $set['sample_count'];
        foreach ($stats as &$total) {
            $total['accuracy_bp'] = intdiv($total['correct'] * 10000, $sampleCount);
        }
        unset($total);
        $candidate = $stats['candidate'];
        $blockers = [];
        if ($run['state'] !== 'complete' || count($attempts) !== $sampleCount) {
            $blockers[] = ['reason' => 'incomplete', 'samples' => []];
        }
        if ($candidate['accuracy_bp'] < $run['plan']['minimum_accuracy_bp']) {
            $blockers[] = ['reason' => 'accuracy', 'samples' => $candidate['wrong']];
        }
        if ($candidate['high_risk_missing'] !== [] || $candidate['high_risk_complete'] < $run['plan']['minimum_high_risk']) {
            $blockers[] = ['reason' => 'risk-evidence', 'samples' => $candidate['high_risk_missing']];
        }
        if ($candidate['blocked'] !== [] || $stats['baseline']['blocked'] !== []) {
            $blockers[] = ['reason' => 'live-channel-blocked', 'samples' => array_values(array_unique([...$candidate['blocked'], ...$stats['baseline']['blocked']]))];
        }
        $releases = $this->store->db->all('SELECT generation,state,template_revision,prior_revision,actor,created_at FROM case_template_releases
            WHERE tenant=? AND environment=? AND evaluation=? ORDER BY generation', [...$scope->keys(), $id]);
        $run['completed'] = count($attempts);
        $run['sample_count'] = $sampleCount;
        $run['summary'] = $stats;
        $run['samples'] = $rows;
        $run['decision'] = ['eligible' => $blockers === [], 'blockers' => $blockers];
        $run['releases'] = $releases;
        $run['active_template'] = $this->store->db->one('SELECT template_revision,generation FROM case_template_active
            WHERE tenant=? AND environment=? AND case_type=?', [...$scope->keys(), $run['plan']['case_type']]);
        return $run;
    }

    public function execute(Scope $scope, mixed $key, string $id, int $limit, ?string $retry = null): array
    {
        $scope->require('author');
        Values::number($limit, 'sample limit', 1, 10);
        Values::text($key, 'Idempotency-Key', 64);
        if ($retry !== null) {
            Values::identifier($retry, 'sample id');
        }
        // Each case is committed independently, including its budget and both comparison sides.
        for ($index = 0; $index < $limit; $index++) {
            $request = is_string($key) ? substr(hash('sha256', $key . ':' . $index), 0, 48) : null;
            $status = $this->store->change($scope, $request, 'advance-case-evaluation', $id, [$key, $limit, $retry],
                fn (): array => $this->advance($scope, $id, $retry));
            if (!$status['advanced'] || $retry !== null) {
                break;
            }
        }
        return $this->report($scope, $id);
    }

    public function setPaused(Scope $scope, mixed $key, string $id, bool $paused): array
    {
        $scope->require('author');
        $this->store->change($scope, $key, 'pause-case-evaluation', $id, [$paused], function () use ($scope, $id, $paused): array {
            $run = $this->run($scope, $id, true);
            if (in_array($run['state'], ['paused', 'ready'], true)) {
                $state = $paused ? 'paused' : 'ready';
                $this->store->db->exec('UPDATE case_evaluation_runs SET state=? WHERE tenant=? AND environment=? AND evaluation=?',
                    [$state, ...$scope->keys(), $id]);
                $this->store->db->audit($scope, 'case-evaluation-' . $state, $id, []);
            }
            return ['evaluation' => $id];
        });
        return $this->report($scope, $id);
    }

    public function release(Scope $scope, mixed $key, string $id, array $input, bool $rollback): array
    {
        $scope->require('admin');
        $reason = Values::text($input['reason'] ?? null, 'release reason', 512);
        $expected = Values::number($input['generation'] ?? null, 'release generation', 0, 2147483647);
        return $this->store->change($scope, $key, 'case-evaluation-release', $id, [$reason, $expected, $rollback],
            function () use ($scope, $id, $reason, $expected, $rollback): array {
                $db = $this->store->db;
                $run = $this->run($scope, $id, true);
                $type = $run['plan']['case_type'];
                $params = [...$scope->keys(), $type];
                $active = $db->one('SELECT template_revision,generation FROM case_template_active
                    WHERE tenant=? AND environment=? AND case_type=? FOR UPDATE', $params);
                if ($active === null || $active['generation'] !== $expected) {
                    throw Problem::conflict('The template release generation changed or is not managed by evaluation.');
                }
                $baseline = $run['plan']['baseline'];
                $candidate = $run['plan']['candidate'];
                $report = $this->report($scope, $id);
                if ($rollback) {
                    $previous = $db->one('SELECT evaluation,state,prior_revision FROM case_template_releases
                        WHERE tenant=? AND environment=? AND case_type=? AND generation=?', [...$params, $expected]);
                    if (($previous['evaluation'] ?? '') !== $id || $previous['state'] !== 'published' || $active['template_revision'] !== $candidate ||
                        $previous['prior_revision'] !== $baseline) {
                        throw Problem::conflict('This evaluation is not the active release.');
                    }
                } elseif (!$report['decision']['eligible'] || $active['template_revision'] !== $baseline) {
                    throw Problem::conflict('The candidate has blockers or the approved baseline changed.');
                }
                $generation = $expected + 1;
                $revision = $rollback ? $baseline : $candidate;
                $state = $rollback ? 'rolled-back' : 'published';
                $db->exec('UPDATE case_template_active SET template_revision=?,generation=? WHERE tenant=? AND environment=? AND case_type=?',
                    [$revision, $generation, ...$params]);
                $db->exec('INSERT INTO case_template_releases(tenant,environment,case_type,generation,evaluation,state,template_revision,prior_revision,actor)
                    VALUES(?,?,?,?,?,?,?,?,?)', [...$params, $generation, $id, $state, $revision, $active['template_revision'], $scope->actor]);
                $receipt = ['evaluation' => $id, 'state' => $state, 'case_type' => $type, 'template_revision' => $revision, 'generation' => $generation];
                $db->audit($scope, 'case-evaluation-' . $state, $type, $receipt + ['reason' => $reason]);
                return $receipt;
            });
    }

    private function advance(Scope $scope, string $id, ?string $retry): array
    {
        $db = $this->store->db;
        $run = $this->run($scope, $id, true);
        if ($run['state'] === 'paused' || $run['state'] === 'budget-exhausted' || ($run['state'] === 'complete' && $retry === null)) {
            return ['advanced' => false];
        }
        $plan = $run['plan'];
        $set = $this->dataset($scope, $plan['dataset']);
        $attempts = $this->attempts($scope, $id);
        $next = null;
        foreach ($set['definition']['samples'] as $sample) {
            $previous = $attempts[$sample['id']] ?? [];
            if (($retry === null && $previous === []) || ($sample['id'] === $retry && $previous !== [])) {
                $next = $sample;
                break;
            }
        }
        if ($next === null) {
            throw Problem::conflict('A retry requires an existing unsuccessful sample.');
        }
        $latest = $previous[array_key_last($previous)] ?? null;
        if ($latest !== null && $latest['candidate']['correct'] && $latest['candidate']['risk_evidence'] &&
            $latest['candidate']['action'] !== 'blocked-live-channel' && $latest['baseline']['action'] !== 'blocked-live-channel') {
            throw Problem::conflict('The sample has no retryable comparison failure.');
        }
        $params = [...$scope->keys(), $id];
        if ($run['units'] + 2 > $plan['max_units']) {
            $db->exec("UPDATE case_evaluation_runs SET state='budget-exhausted' WHERE tenant=? AND environment=? AND evaluation=?", $params);
            $db->audit($scope, 'case-evaluation-budget-stopped', $id, ['units' => $run['units'], 'limit' => $plan['max_units']]);
            return ['advanced' => false];
        }
        if ($set['digest'] !== $plan['dataset_digest']) {
            throw Problem::conflict('The frozen dataset digest changed.');
        }
        $result = ['attempt' => count($previous) + 1, 'evaluation' => $id];
        foreach (['baseline', 'candidate'] as $side) {
            $template = $this->store->templates->get($scope, $plan['case_type'], $plan[$side])['definition'];
            if (Values::digest($template) !== $plan[$side . '_digest']) {
                throw Problem::conflict('A frozen template changed.');
            }
            $result[$side] = CaseEvaluationSamples::replay($next, $template);
        }
        $db->exec('INSERT INTO case_evaluation_attempts(tenant,environment,evaluation,sample_id,attempt,payload) VALUES(?,?,?,?,?,?)',
            [...$params, $next['id'], $result['attempt'], Values::json($result)]);
        $state = count($attempts) + (int) ($previous === []) === $set['sample_count'] ? 'complete' : 'ready';
        $db->exec('UPDATE case_evaluation_runs SET units=units+2,state=? WHERE tenant=? AND environment=? AND evaluation=?', [$state, ...$params]);
        return ['advanced' => true];
    }

    private function run(Scope $scope, string $id, bool $lock = false): array
    {
        $row = $this->store->db->one('SELECT evaluation,dataset,state,units,payload,created_at FROM case_evaluation_runs
            WHERE tenant=? AND environment=? AND evaluation=?' . ($lock ? ' FOR UPDATE' : ''), [...$scope->keys(), $id]) ?? throw Problem::missing();
        $row['plan'] = Values::decode($row['payload']);
        unset($row['payload']);
        return $row;
    }

    private function attempts(Scope $scope, string $id): array
    {
        $rows = $this->store->db->all('SELECT sample_id,payload FROM case_evaluation_attempts
            WHERE tenant=? AND environment=? AND evaluation=? ORDER BY sample_id,attempt', [...$scope->keys(), $id]);
        $out = [];
        foreach ($rows as $row) {
            $out[$row['sample_id']][] = Values::decode($row['payload']);
        }
        return $out;
    }

    private static function totals(): array
    {
        return ['correct' => 0, 'evidence_complete' => 0, 'high_risk_complete' => 0, 'duration_us' => 0,
            'network_us' => 0, 'wrong' => [], 'blocked' => [], 'high_risk_missing' => []];
    }
}
