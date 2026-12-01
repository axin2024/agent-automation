<?php

declare(strict_types=1);

use AgentAutomation\Application;
use AgentAutomation\Problem;
use AgentAutomation\Scope;

function modelRolloutRoutes(Application $app, Scope $scope, string $method, string $path, array $input): never
{
    $key = $_SERVER['HTTP_IDEMPOTENCY_KEY'] ?? null;
    $rollouts = $app->caseRollouts;
    if ($path === '/api/model-rollouts') {
        if ($method === 'GET') { respond($rollouts->list($scope)); }
        respond($rollouts->create($scope, $key, $input), 201);
    }
    if (!preg_match('~^/api/model-rollouts/([a-f0-9]{32})(/.*)?$~D', $path, $match)) { throw Problem::missing(); }
    $id = $match[1];
    $rest = $match[2] ?? '';
    if ($method === 'GET' && $rest === '') { respond($rollouts->report($scope, $id)); }
    if ($method !== 'POST') { throw Problem::missing(); }
    if ($rest === '/review') { respond($rollouts->review($scope, $key, $id, $input)); }
    if (in_array($rest, ['/canary', '/stop', '/revoke'], true)) {
        respond($rollouts->stage($scope, $key, $id, substr($rest, 1), $input));
    }
    if (preg_match('~^/cases/([a-f0-9]{32})/queue$~D', $rest, $m)) {
        respond($rollouts->queueCase($scope, $key, $id, $m[1], $app->caseEvidence));
    }
    if (preg_match('~^/requests/([a-f0-9]{32})/(run|meter|accept)$~D', $rest, $m)) {
        respond(match ($m[2]) {
            'run' => $app->caseModelCalls->step($scope, $id, $m[1]),
            'meter' => $app->caseModelCalls->meter($scope, $key, $id, $m[1], $input),
            'accept' => $rollouts->accept($scope, $key, $id, $m[1]),
        });
    }
    throw Problem::missing();
}
