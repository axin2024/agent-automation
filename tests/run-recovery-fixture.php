<?php

declare(strict_types=1);

use AgentAutomation\Application;
use AgentAutomation\Db;
use AgentAutomation\Scope;
use AgentAutomation\Values;

require dirname(__DIR__) . '/bootstrap.php';

$app = new Application(Db::connect());
$scope = new Scope('recovery-test', 'test', 'operator', 'admin');
if (($argv[1] ?? null) === 'verify') {
    $fixture = Values::decode(getenv('AUTOMATION_TEST_RECOVERY_FIXTURE'));
    $run = $app->runs->detail($scope, $fixture['run']);
    $previous = $app->runs->detail($scope, $fixture['lease_run']);
    $receipts = $app->deliveries->inbox($scope);
    $delivery = $app->deliveries->forRun($scope, $fixture['run']);
    $last = $app->deliveries->latestReceipt($scope, $fixture['run']);
    if ($run['state'] !== 'completed' || $run['result'] !== 'sent' || $run['retry_start']['node'] !== 'lookup' ||
        $run['retry_start']['reason'] !== 'order-correction' || $previous['retry_start']['reason'] !== 'worker-lease' ||
        count($receipts) !== 1 || count($delivery) !== 1 || $delivery[0]['attempts'] !== 1 ||
        $receipts[0]['receipt'] !== $fixture['receipt'] || $last['receipt'] !== $fixture['receipt']) {
        throw new RuntimeException('Restored work, retry starts, or confirmed receipt changed.');
    }
    echo Values::json(['run_recovery_restore' => 'passed', 'run' => $run['id'], 'latest_receipt' => $last]);
    exit;
}

$credential = $app->access->provision($scope->tenant, $scope->environment, $scope->actor, $scope->role, 1);
$sample = Values::decode(file_get_contents(dirname(__DIR__) . '/public/sample.json'));
$app->connections->put($scope, 'orders-demo', 'orders', 0, [], null);
$app->connections->put($scope, 'draft-demo', 'model', 0, [], null);
$app->connections->put($scope, 'inbox-demo', 'inbox', 0, ['recipient_domain' => 'example.test'], null);
$app->orders->put($scope, 'ORD-4001', 'shipped', 0);
$app->flows->save($scope, 'customer-care', $sample['definition'], $sample['bindings'], 0, true);
$event = $sample['event'];
$lease = $app->runs->trigger($scope, 'customer-care', 'fixture', array_replace($event, [
    'message' => '<expired-lease@example.test>', 'subject' => 'Business hours?', 'body' => 'Are you open?',
]));
if (!$app->engine->step()) {
    throw new RuntimeException('The fixture worker could not start.');
}
$changed = $app->db->exec("UPDATE runs SET state='running',lease_until=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND
    WHERE tenant=? AND environment=? AND id=? AND state='queued' AND `cursor`='classify'",
    [...$scope->keys(), $lease['id']]);
if ($changed !== 1) {
    throw new RuntimeException('Could not stage the expired classify lease.');
}
drainFixture($app);

$run = $app->runs->trigger($scope, 'customer-care', 'fixture', array_replace($event, [
    'message' => '<recover-receipt@example.test>', 'subject' => 'Return parcel ORD-9998', 'body' => 'Return ORD-9998?',
]));
drainFixture($app);
$waiting = $app->runs->detail($scope, $run['id']);
$app->runs->correct($scope, $run['id'], $waiting['revision'], 'ORD-4001');
drainFixture($app);
$approval = $app->approvals->latest($scope, $run['id'], 'review');
$app->approvals->decide($scope, $run['id'], 'review', $approval['revision'], $approval['digest'], 'approve');
if (!$app->engine->step() || !$app->deliveries->pump(true)) {
    throw new RuntimeException('Could not stage the lost acknowledgement.');
}
[$delivery] = $app->deliveries->forRun($scope, $run['id']);
[$inbox] = $app->deliveries->inbox($scope);
if ($delivery['state'] !== 'unknown' || $delivery['attempts'] !== 1 || $app->deliveries->latestReceipt($scope, $run['id']) !== null) {
    throw new RuntimeException('Expected an unknown acknowledgement with a committed inbox entry.');
}
echo Values::json(['token' => $credential['token'], 'run' => $run['id'], 'lease_run' => $lease['id'],
    'operation' => $delivery['operation'], 'receipt' => $inbox['receipt']]);

function drainFixture(Application $app): void
{
    for ($index = 0; $index < 10; $index++) {
        if (!$app->engine->step()) {
            return;
        }
    }
    throw new RuntimeException('Fixture reached the execution limit.');
}
