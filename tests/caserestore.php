<?php

declare(strict_types=1);

use AgentAutomation\Application;
use AgentAutomation\Db;
use AgentAutomation\Values;

require dirname(__DIR__) . '/bootstrap.php';
require __DIR__ . '/case-fixtures.php';

$db = Db::connect();
$app = new Application($db);
$scope = $app->access->identify('Bearer ' . getenv('AUTOMATION_SMOKE_TOKEN'));
$case = $app->cases->detail($scope, $argv[1]);
$decisions = $app->caseDecisions->list($scope, $argv[1]);
$byID = array_column($decisions, null, 'decision_id');
$applied = $byID[$argv[2]] ?? [];
$old = $byID[$argv[4]] ?? [];
$round = (int) ($argv[7] ?? '1');
$state = $round > 1 ? 'investigating' : 'closed';
caseCheck($case['state'] === $state && $case['case_round'] === $round && count($decisions) === 2 &&
    ($applied['state'] ?? '') === 'executed' && $applied['case_round'] === 1 &&
    $applied['receipt_id'] === $argv[3] && $applied['args_hash'] === $argv[6] &&
    array_column($applied['votes'], 'args_hash') === [$argv[6], $argv[6]] && ($old['state'] ?? '') === 'invalidated' &&
    $old['receipt_id'] === null && $old['args_hash'] === $argv[5] && array_column($old['votes'], 'args_hash') === [$argv[5]] &&
    !$app->caseDispatch->pump(),
    'Case decision, signatures and receipt survive independent restore.');
if ($round > 1) {
    $watch = $app->cases->detail($scope, $argv[8]);
    caseCheck($watch['assignments'][0]['assignee'] === 'investigator' && $watch['escalations'][0]['escalation_id'] === $argv[9] &&
        count($watch['escalations']) === 1, 'Named responsibility and the unique escalation survive independent restore.');
}
echo Values::json(['case_restore' => 'passed', 'case_id' => $case['case_id'], 'receipt_id' => $applied['receipt_id'],
    'votes' => count($applied['votes']), 'invalidated_votes' => count($old['votes']), 'new_dispatches' => 0, 'state' => $case['state'],
    'case_round' => $round, 'escalation' => $argv[9] ?? null]), PHP_EOL;
