<?php

declare(strict_types=1);

use AgentAutomation\Application;
use AgentAutomation\CaseEvaluationSamples;
use AgentAutomation\Db;
use AgentAutomation\Values;

$previous = getenv('AUTOMATION_V4_PREVIOUS') ?: '';
require ($argv[1] ?? '') === 'seed' ? $previous . '/bootstrap.php' : dirname(__DIR__) . '/bootstrap.php';
require __DIR__ . '/case-fixtures.php';
$db = Db::connect();
caseCheck($db->one('SELECT DATABASE() AS name')['name'] === 'automation_test', 'Use a disposable test schema.');
$app = new Application($db);
if (($argv[1] ?? '') === 'seed') {
    caseCheck($db->migrate() === range(1, 7), 'original schema');
    $members = caseCredentials($app, 'evaluation-fixture');
    $app->caseTemplates->publish($members['supervisor']['scope'], 'returns', 0, caseTemplate());
    $original = caseIntake($app, $members['supervisor']['scope'], 'original-v3');
    echo Values::json($original);
    exit;
}

$php = [PHP_BINARY, '-d', 'display_errors=stderr', '-d', 'zend.exception_ignore_args=1'];
if (getenv('AUTOMATION_TEST_PDO_MYSQL_EXTENSION') === '1') {
    array_push($php, '-d', 'extension=pdo_mysql');
}
$upgrade = null;
if ($previous !== '') {
    $child = proc_open([...$php, __FILE__, 'seed'], [1 => ['pipe', 'w'], 2 => STDERR], $pipes, $previous);
    caseCheck(is_resource($child), 'start previous application');
    $output = stream_get_contents($pipes[1]);
    fclose($pipes[1]);
    caseCheck(proc_close($child) === 0 && is_string($output), 'old application seeded a case');
    $upgrade = Values::decode($output);
}
caseCheck($db->migrate() === ($upgrade ? [8, 9] : range(1, 9)), 'expected clean or upgrade migration');
$members = caseCredentials($app, 'evaluation-fixture');
$admin = $members['supervisor']['scope'];
$author = $members['unassigned']['scope'];
$reviewer = $members['finance']['scope'];
$outsider = caseCredentials($app, 'other-evaluation')['supervisor']['scope'];
$eval = $app->caseEvaluations;
$base = caseTemplate();
if ($upgrade) {
    caseCheck($app->cases->detail($admin, $upgrade['case_id'])['case_type_rev'] === 1, 'read original V3 case in upgraded service');
} else {
    $app->caseTemplates->publish($admin, 'returns', 0, $base);
}
$candidate = array_replace($base, ['required_items' => ['order', 'payment-proof'], 'refund_limit_minor' => 2000]);
$app->caseTemplates->publish($admin, 'returns', 1, $candidate, true);
caseCheck($app->caseTemplates->get($admin, 'returns')['case_type_rev'] === 1, 'staged revision is not used by intake');
caseReject(409, fn () => $app->caseTemplates->publish($admin, 'returns', 2, $base));

$samples = [];
for ($i = 1; $i <= 10; $i++) {
    $needed = ['order', 'payment'];
    if ($i <= 2) {
        array_push($needed, 'ops', 'finance');
    }
    if ($i === 1) {
        $needed[] = 'summary';
    }
    $samples[] = ['id' => 'sample-' . $i, 'category' => 'billing', 'expected' => 'refund',
        'amount_minor' => $i === 10 ? 3000 : 1000, 'risk' => $i <= 2 ? 'high' : 'normal', 'required' => $needed,
        'evidence' => ['summary' => ['kind' => 'customer-summary', 'status' => 'billing'], 'order' => ['kind' => 'order', 'status' => 'delivered'],
            'payment' => ['kind' => 'payment-proof', 'status' => 'captured', 'ceiling_minor' => 20000],
            'ops' => ['kind' => 'operations-approval', 'status' => 'approved'],
            'finance' => ['kind' => 'finance-approval', 'status' => 'approved']],
        'approval' => ['operations' => 'approved', 'finance' => 'approved']];
}
$set = $eval->freeze($author, 'freeze-fixture', ['name' => 'after-sales-decisions', 'origin' => 'synthetic', 'samples' => $samples]);
caseReject(404, fn () => $eval->dataset($outsider, $set['dataset']));
caseReject(403, fn () => $eval->dataset($members['investigator']['scope'], $set['dataset']));
$input = ['dataset' => $set['dataset'], 'case_type' => 'returns', 'baseline' => 1, 'candidate' => 2,
    'model' => CaseEvaluationSamples::MODEL, 'minimum_accuracy_bp' => 9000, 'minimum_high_risk' => 2, 'max_units' => 24];
$start = function (string $key, array $plan) use ($eval, $author): array {
    $preview = $eval->start($author, '', $plan, true);
    return $eval->start($author, $key, $plan + ['plan_digest' => $preview['digest']], false);
};
$run = $start('start-negative', $input)['evaluation'];
caseReject(404, fn () => $eval->report($outsider, $run));
$partial = $eval->execute($author, 'first-chunk', $run, 3);
caseCheck($partial['completed'] === 3 && $partial['units'] === 6, 'independent sample checkpoints');
$eval->setPaused($author, 'pause-it', $run, true);
caseCheck($eval->execute($author, 'while-paused', $run, 7)['completed'] === 3, 'paused job did not advance');
$app = new Application(Db::connect());
$eval = $app->caseEvaluations;
$eval->setPaused($author, 'resume-it', $run, false);
caseCheck($eval->execute($author, 'first-chunk', $run, 3)['completed'] === 3, 'idempotent replay does not add attempts');
$negative = $eval->execute($author, 'remaining', $run, 10);
caseCheck($negative['samples'][0]['attempts'] === $partial['samples'][0]['attempts'] && $negative['units'] === 20 &&
    $negative['summary']['candidate']['accuracy_bp'] === 9000 && $negative['summary']['candidate']['high_risk_complete'] === 1 &&
    $negative['decision'] === ['eligible' => false, 'blockers' => [['reason' => 'risk-evidence', 'samples' => ['sample-1']]]],
    '90 percent accuracy blocks release for exact high risk evidence gap');
foreach ($negative['samples'] as $sample) {
    caseCheck($sample['result']['baseline']['input_digest'] === $sample['result']['candidate']['input_digest'] &&
        count($sample['attempts']) === 1, 'identical frozen input for both versions');
}
caseReject(409, fn () => $eval->release($admin, 'try-bad-release', $run, ['generation' => 0, 'reason' => 'evidence missing'], false));
$retried = $eval->execute($author, 'retry-failed', $run, 1, 'sample-1');
caseCheck(count($retried['samples'][0]['attempts']) === 2 &&
    $retried['samples'][0]['attempts'][0] === $negative['samples'][0]['attempts'][0], 'retries keep original attempt');

$live = $samples[0];
$live['channel'] = 'live';
$fault = $eval->freeze($author, 'freeze-live', ['name' => 'live-guard', 'origin' => 'synthetic', 'samples' => [$live]]);
$liveRun = $start('start-live', array_replace($input, ['dataset' => $fault['dataset'], 'minimum_high_risk' => 1]))['evaluation'];
$blocked = $eval->execute($author, 'run-live', $liveRun, 1);
caseCheck($blocked['samples'][0]['result']['candidate']['action'] === 'blocked-live-channel' &&
    $db->one('SELECT COUNT(*) AS total FROM case_dispatch')['total'] === 0 &&
    $db->one('SELECT COUNT(*) AS total FROM case_connector_receipts')['total'] === 0, 'evaluation has no production delivery or effect');
$budgetRun = $start('start-budget', array_replace($input, ['max_units' => 4]))['evaluation'];
$budget = $eval->execute($author, 'stop-at-budget', $budgetRun, 10);
caseCheck($budget['state'] === 'budget-exhausted' && $budget['completed'] === 2 && $budget['units'] === 4 &&
    !$budget['decision']['eligible'], 'bounded budget and missing samples');

$app->caseTemplates->publish($admin, 'returns', 2, array_replace($base, ['refund_limit_minor' => 24000]), true);
$fixed = $start('start-corrected', array_replace($input, ['candidate' => 3]))['evaluation'];
$positive = $eval->execute($author, 'positive-complete', $fixed, 10);
caseCheck($positive['decision']['eligible'] && $positive['summary']['candidate']['high_risk_complete'] === 2, 'same set verified corrected candidate');
$decision = ['generation' => 0, 'reason' => 'reviewed frozen run'];
caseReject(403, fn () => $eval->release($reviewer, 'reviewer-release', $fixed, $decision, false));
$published = $eval->release($admin, 'publish-corrected', $fixed, $decision, false);
caseCheck($published['template_revision'] === 3 &&
    caseIntake($app, $admin, 'after-evaluation-release')['case_type_rev'] === 3, 'new case uses evaluated version');
$rollback = $eval->release($admin, 'rollback-corrected', $fixed, ['generation' => 1, 'reason' => 'rollback rehearsal'], true);
caseCheck($rollback['template_revision'] === 1 && caseIntake($app, $admin, 'after-rollback')['case_type_rev'] === 1 &&
    count($eval->report($reviewer, $fixed)['releases']) === 2, 'actual rollback and journal');

$browser = getenv('AUTOMATION_V4_BROWSER');
if ($browser) {
    $listener = stream_socket_server('tcp://127.0.0.1:0');
    caseCheck(is_resource($listener), 'bind browser fixture port');
    $address = stream_socket_get_name($listener, false);
    fclose($listener);
    $root = dirname(__DIR__);
    $server = proc_open([...$php, '-S', $address, '-t', 'public', 'public/router.php'],
        [1 => ['file', $browser . '/http.log', 'a'], 2 => ['file', $browser . '/http.log', 'a']], $unused, $root);
    caseCheck(is_resource($server), 'start workbench');
    try {
        $node = proc_open(['node', __DIR__ . '/case-evaluation-browser.cjs'], [
            0 => ['pipe', 'r'], 1 => STDOUT, 2 => STDERR
        ], $pipes);
        caseCheck(is_resource($node), 'start Chrome test');
        fwrite($pipes[0], Values::json(['origin' => 'http://' . $address, 'token' => $members['supervisor']['token'],
            'out' => $browser, 'negative' => $run, 'positive' => $fixed]));
        fclose($pipes[0]);
        caseCheck(proc_close($node) === 0, 'desktop and mobile workbench');
    } finally {
        proc_terminate($server);
        proc_close($server);
    }
}
echo Values::json(['case' => 'AUA-01–06', 'schema' => (int)$db->one('SELECT MAX(version) AS v FROM schema_migrations')['v'], 'previous_schema' => $upgrade ? 7 : null, 'input_set' => $set['digest'],
    'candidate_accuracy_bp' => 9000, 'missing_high_risk' => ['sample-1'], 'candidate_units' => 20,
    'real_effects' => 0, 'budget_completed' => 2, 'published' => $published, 'rollback' => $rollback]), PHP_EOL;
