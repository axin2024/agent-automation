<?php

declare(strict_types=1);

namespace AgentAutomation;

final class Application
{
    private const EVALUATION_LABELS = ['classification-correct', 'classification-wrong', 'extraction-correct', 'extraction-wrong', 'needs-human'];
    public readonly Access $access;
    public readonly Orders $orders;
    public readonly Connections $connections;
    public readonly Workflows $flows;
    public readonly Runs $runs;
    public readonly Approvals $approvals;
    public readonly ReviewBatches $reviewBatches;
    public readonly Retention $retention;
    public readonly Deliveries $deliveries;
    public readonly Engine $engine;
    public readonly Cases $cases;
    public readonly CaseTemplates $caseTemplates;
    public readonly CaseAssignments $caseAssignments;
    public readonly CaseEvidence $caseEvidence;
    public readonly CaseAssistant $caseAssistant;
    public readonly CaseDecisions $caseDecisions;
    public readonly CaseDispatch $caseDispatch;
    public readonly CaseEvaluations $caseEvaluations;
    public readonly CaseRollouts $caseRollouts;
    public readonly CaseModelCalls $caseModelCalls;

    public function __construct(public readonly Db $db, ?\Closure $caseClock = null)
    {
        $this->access = new Access($db);
        $this->connections = new Connections($db);
        $this->orders = new Orders($db);
        $this->flows = new Workflows($db, $this->connections);
        $this->runs = new Runs($db, $this->flows, $this->orders);
        $this->approvals = new Approvals($db, $this->runs, $this->flows, $this->orders, $this->connections);
        $this->reviewBatches = new ReviewBatches($db, $this->approvals);
        $this->retention = new Retention($db);
        $this->deliveries = new Deliveries($db, $this->runs, $this->flows, $this->approvals);
        $this->engine = new Engine($db, $this->runs, $this->flows, $this->connections, $this->orders,
            new DraftModel($this->connections), $this->approvals, $this->deliveries);
        $this->caseTemplates = new CaseTemplates($db, $this->flows);
        $caseStore = new CaseStore($db, $this->caseTemplates, $caseClock);
        $this->caseEvaluations = new CaseEvaluations($caseStore);
        $this->caseRollouts = new CaseRollouts($caseStore,$this->caseEvaluations);
        $this->caseModelCalls = new CaseModelCalls($caseStore,$this->caseRollouts);
        $this->cases = new Cases($caseStore,$this->caseRollouts);
        $this->caseEvidence = new CaseEvidence($caseStore);
        $this->caseAssignments = new CaseAssignments($caseStore, $this->caseEvidence);
        $this->caseAssistant = new CaseAssistant($caseStore, $this->caseEvidence);
        $this->caseDecisions = new CaseDecisions($caseStore, $this->caseEvidence);
        $this->caseDispatch = new CaseDispatch($caseStore);
    }

    public function limits(Scope $scope, int $maxOpen, int $dailyTokens): array
    {
        $scope->require('admin');
        Values::number($maxOpen, 'open run limit', 1, 20000);
        Values::number($dailyTokens, 'daily token limit', 0, 10000000);
        return $this->db->transaction(function () use ($scope, $maxOpen, $dailyTokens): array {
            $this->db->exec('UPDATE tenants SET max_open=?, daily_tokens=? WHERE tenant=?', [$maxOpen, $dailyTokens, $scope->tenant]);
            $info = ['max_open' => $maxOpen, 'daily_tokens' => $dailyTokens];
            $this->db->audit($scope, 'tenant-limits', $scope->tenant, $info);
            return $info;
        });
    }

    public function verifyConnection(Scope $scope, string $name, int $expected, array $fixture): array
    {
        $scope->require('admin');
        return $this->db->transaction(function () use ($scope, $name, $expected, $fixture): array {
            $connection = $this->connections->active($scope, $name, null, true) ?? throw Problem::missing();
            if ($connection['revision'] !== $expected) {
                throw Problem::conflict('The connection changed. Test its current revision.');
            }
            $result = ['connection' => $name, 'revision' => $expected, 'capability' => $connection['capability']];
            switch ($connection['capability']) {
                case 'orders':
                    $order = Orders::orderNumber(Values::text($fixture['order_no'] ?? null, 'order number', 32));
                    $row = $this->orders->get($scope, $order) ?? throw Problem::missing();
                    return $result + ['check' => 'order-read', 'order' => $row];
                case 'inbox':
                    $this->connections->ensureRecipient($connection, Values::email($fixture['recipient'] ?? null));
                    return $result + ['check' => 'recipient-allowed'];
                case 'model':
                    $token = $this->connections->token($scope, $connection);
                    return $result + ['check' => 'model-settings', 'credential_configured' => $token !== '',
                        'fields' => $connection['settings']['fields'], 'rates' => $connection['settings']['rates'] ?? null];
            }
            throw Problem::invalid('Unsupported connection capability.');
        });
    }

    public function statistics(Scope $scope): array
    {
        $scope->require('operator', 'author', 'approver');
        return [
            'runs' => $this->db->all('SELECT state,COUNT(*) AS count FROM runs WHERE tenant=? AND environment=? GROUP BY state',
                $scope->keys()),
            'deliveries' => $this->db->all('SELECT state,COUNT(*) AS count FROM deliveries WHERE tenant=? AND environment=? GROUP BY state',
                $scope->keys()),
            'models' => $this->db->all('SELECT mode,provider,state,COUNT(*) AS count,SUM(reserved_tokens) AS reserved,
                SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,AVG(milliseconds) AS mean_ms
                FROM model_usage WHERE tenant=? AND environment=? AND started_at>=UTC_DATE() GROUP BY mode,provider,state',
                $scope->keys()),
            'model_costs' => $this->db->all("SELECT c.currency,COUNT(*) AS calls,COUNT(c.estimate_micros) AS estimated_calls,
                SUM(c.estimate_micros) AS estimate_micros FROM model_usage m
                LEFT JOIN model_costs c USING(tenant,environment,run,node,attempt)
                WHERE m.tenant=? AND m.environment=? AND m.mode='live' AND m.started_at>=UTC_DATE()
                GROUP BY c.currency ORDER BY c.currency", $scope->keys()),
            'operation_durations' => $this->db->all('SELECT kind,COUNT(*) AS count,SUM(microseconds) AS total_us,
                AVG(microseconds) AS mean_us FROM operation_durations WHERE tenant=? AND environment=? GROUP BY kind ORDER BY kind',
                $scope->keys()),
            'evaluations' => $this->db->all("SELECT detail->>'$.label' AS label,COUNT(*) AS count FROM audit
                WHERE tenant=? AND environment=? AND action='evaluation' GROUP BY label ORDER BY label", $scope->keys()),
        ];
    }

    public function audit(Scope $scope, int $after): array
    {
        $scope->require('operator', 'author', 'approver');
        $list = $this->db->all('SELECT id,actor,action,object,detail,happened_at FROM audit
            WHERE tenant=? AND environment=? AND id>? ORDER BY id LIMIT 100', [...$scope->keys(), $after]);
        foreach ($list as &$event) {
            $event['detail'] = Values::decode($event['detail']);
        }
        return $list;
    }

    public function feedback(Scope $scope, string $run, string $node, string $label, ?int $history = null, ?string $basis = null): array
    {
        $scope->require('operator', 'approver');
        Values::identifier($node, 'node');
        if (!in_array($label, self::EVALUATION_LABELS, true)) {
            throw Problem::invalid('Unknown evaluation label.');
        }
        if ($basis !== null) {
            $basis = Values::text($basis, 'review basis', 500);
        }
        $this->runs->row($scope, $run);
        $criterion = $history === null ? '' : ' AND id=?';
        $args = [...$scope->keys(), $run, $node];
        if ($history !== null) {
            $args[] = $history;
        }
        $execution = $this->db->one("SELECT id FROM node_history WHERE tenant=? AND environment=? AND run=? AND node=?
            AND outcome<>'retry-start'" . $criterion . ' ORDER BY id DESC LIMIT 1', $args);
        if ($execution === null) {
            throw Problem::missing();
        }
        $value = ['node' => $node, 'label' => $label, 'history_id' => $execution['id']];
        if ($basis !== null) {
            $value['basis'] = $basis;
        }
        $this->db->audit($scope, 'evaluation', $run, $value);
        return $value;
    }

    public function evaluations(Scope $scope, string $run): array
    {
        $scope->require('operator', 'author', 'approver');
        return $this->db->all("SELECT actor,detail->>'$.node' AS node,detail->>'$.label' AS label,
            detail->>'$.history_id' AS history_id,detail->>'$.basis' AS basis,happened_at FROM audit
            WHERE tenant=? AND environment=? AND action='evaluation' AND object=? ORDER BY id DESC LIMIT 50", [...$scope->keys(), $run]);
    }

    public function evaluationSamples(Scope $scope, string $label, int $before): array
    {
        $scope->require('operator', 'author', 'approver');
        if (!in_array($label, self::EVALUATION_LABELS, true)) {
            throw Problem::invalid('Unknown evaluation label.');
        }
        $rows = $this->db->all("SELECT a.id,a.object AS run,a.actor,a.happened_at,a.detail->>'$.node' AS node,
            a.detail->>'$.basis' AS basis,r.flow,r.graph_revision,h.id AS history_id,h.attempt,h.outcome,h.detail AS evidence,
            h.happened_at AS executed_at FROM audit a
            LEFT JOIN runs r ON (r.tenant,r.environment,r.id)=(a.tenant,a.environment,a.object)
            LEFT JOIN node_history h ON (h.tenant,h.environment,h.run)=(a.tenant,a.environment,a.object)
                AND h.id=CAST(a.detail->>'$.history_id' AS UNSIGNED) AND h.node=(a.detail->>'$.node')
            WHERE a.tenant=? AND a.environment=? AND a.action='evaluation' AND a.detail->>'$.label'=?
                AND (?=0 OR a.id<?) ORDER BY a.id DESC LIMIT 51", [...$scope->keys(), $label, $before, $before]);
        $items = array_slice($rows, 0, 50);
        foreach ($items as &$item) {
            $item['evidence'] = $item['evidence'] === null ? null : Values::decode($item['evidence']);
        }
        return ['label' => $label, 'samples' => $items, 'next' => count($rows) > 50 ? $items[49]['id'] : null];
    }
}
