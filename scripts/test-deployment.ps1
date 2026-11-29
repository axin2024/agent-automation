param(
    [Parameter(Mandatory)][string]$Php,
    [string[]]$Extensions,
    [Parameter(Mandatory)][string]$Fixture,
    [Parameter(Mandatory)][string]$MySQLBin,
    [Parameter(Mandatory)][int]$Port,
    [Parameter(Mandatory)][string]$RootPassword
)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$mysql = Join-Path $MySQLBin 'mysql.exe'
$dump = Join-Path $MySQLBin 'mysqldump.exe'
$client = @('--no-defaults', '--protocol=TCP', '--host=127.0.0.1', "--port=$Port")
$web = $null
$worker = $null
$caseModel = $null
$oldCaseURL = $env:AUTOMATION_CASE_MODEL_URL
$oldCaseName = $env:AUTOMATION_CASE_MODEL_NAME
$oldToken = $env:AUTOMATION_SMOKE_TOKEN
$oldRecovery = $env:AUTOMATION_TEST_RECOVERY_FIXTURE
$oldDsn = $env:AUTOMATION_MYSQL_DSN
$oldPwd = $env:MYSQL_PWD
try {
    & $Php @Extensions bin/automation.php migrate
    if ($LASTEXITCODE -ne 0) { throw 'Migrations failed.' }
    $provisioned = & $Php @Extensions bin/automation.php provision deployment test fixture-admin admin 1
    if ($LASTEXITCODE -ne 0) { throw 'Provisioning failed.' }
    $env:AUTOMATION_SMOKE_TOKEN = ($provisioned | ConvertFrom-Json).token
    if ($env:AUTOMATION_TEST_CASE_BROWSER_REPORT) {
        $modelListener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $modelListener.Start()
        try { $modelPort = $modelListener.LocalEndpoint.Port } finally { $modelListener.Stop() }
        $env:AUTOMATION_CASE_MODEL_URL = "http://127.0.0.1:$modelPort/v1/chat/completions"
        $env:AUTOMATION_CASE_MODEL_NAME = 'bounded-fixture'
        $caseModel = Start-Process -FilePath $Php -ArgumentList @('-S',"127.0.0.1:$modelPort",'tests/fixtures/case-model.php') `
            -WorkingDirectory $project -RedirectStandardError (Join-Path $Fixture 'case-model.log') -PassThru -WindowStyle Hidden
    }
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { $httpPort = $listener.LocalEndpoint.Port } finally { $listener.Stop() }
    $baseUrl = "http://127.0.0.1:$httpPort"
    $web = Start-Process -FilePath $Php -ArgumentList (@($Extensions) + @('-S',"127.0.0.1:$httpPort",'-t','public','public/router.php')) `
        -WorkingDirectory $project -RedirectStandardError (Join-Path $Fixture 'web.log') -PassThru -WindowStyle Hidden
    $worker = Start-Process -FilePath $Php -ArgumentList (@($Extensions) + @('bin/automation.php','worker')) `
        -WorkingDirectory $project -RedirectStandardError (Join-Path $Fixture 'worker.log') -PassThru -WindowStyle Hidden
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        if ($web.HasExited -or $worker.HasExited) { throw 'Web or worker process stopped before readiness.' }
        try {
            $ready = (Invoke-RestMethod "$baseUrl/api/health" -TimeoutSec 2 -NoProxy).status -eq 'ready'
            if ($ready) { break }
        } catch { Start-Sleep -Milliseconds 100 }
    }
    if (!$ready) { throw 'Web API did not become ready.' }
    $workbench = Invoke-WebRequest "$baseUrl/" -TimeoutSec 2 -NoProxy
    if ($workbench.Content -notmatch '流程工作台' -or !$workbench.Headers['Content-Security-Policy']) { throw 'Workbench entry failed.' }
    $evidence = & $Php @Extensions scripts/smoke.php $baseUrl
    if ($LASTEXITCODE -ne 0) { throw 'HTTP sample failed.' }
    if ($env:AUTOMATION_TEST_CONNECTOR_BROWSER_REPORT) {
        $oldReaderToken = $env:AUTOMATION_CONNECTOR_READER_TOKEN
        try {
            $connectorReader = & $Php @Extensions bin/automation.php provision deployment test connector-reader operator 1
            if ($LASTEXITCODE -ne 0) { throw 'Connector reader provisioning failed.' }
            $env:AUTOMATION_CONNECTOR_READER_TOKEN = ($connectorReader | ConvertFrom-Json).token
            node scripts/browser-connectors.cjs $baseUrl $env:AUTOMATION_TEST_CONNECTOR_BROWSER_REPORT
            if ($LASTEXITCODE -ne 0) { throw 'Browser connector scenario failed.' }
        } finally {
            $env:AUTOMATION_CONNECTOR_READER_TOKEN = $oldReaderToken
        }
    }
    if ($env:AUTOMATION_TEST_RUN_BROWSER_REPORT) {
        node scripts/browser-runs.cjs $baseUrl $env:AUTOMATION_TEST_RUN_BROWSER_REPORT
        if ($LASTEXITCODE -ne 0) { throw 'Browser run scenario failed.' }
    }
    if ($env:AUTOMATION_TEST_BROWSER_REPORT) {
        node scripts/browser-template.cjs $baseUrl $env:AUTOMATION_TEST_BROWSER_REPORT
        if ($LASTEXITCODE -ne 0) { throw 'Browser workbench scenarios failed.' }
    }
    if ($env:AUTOMATION_TEST_CASE_BROWSER_REPORT) {
        $caseEnvironment = @{}
        try {
            foreach ($pair in @('investigator/operator','deputy/operator','operations/operator','finance/approver','decision-owner/approver')) {
                $actor, $role = $pair.Split('/')
                $key = 'AUTOMATION_CASE_TOKEN_' + $actor.ToUpperInvariant().Replace('-','_')
                $caseEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
                $provision = & $Php @Extensions bin/automation.php provision deployment test $actor $role 1
                if ($LASTEXITCODE -ne 0) { throw 'Case test credential provisioning failed.' }
                [Environment]::SetEnvironmentVariable($key, ($provision | ConvertFrom-Json).token, 'Process')
            }
            $caseEnvironment['AUTOMATION_CASE_OVERNIGHT'] = $env:AUTOMATION_CASE_OVERNIGHT
            $overnight = & $Php @Extensions tests/cases.php --overnight-fixture
            if ($LASTEXITCODE -ne 0) { throw 'Overnight case fixture failed.' }
            $env:AUTOMATION_CASE_OVERNIGHT = $overnight
            node scripts/browser-cases.cjs $baseUrl $env:AUTOMATION_TEST_CASE_BROWSER_REPORT
            if ($LASTEXITCODE -ne 0) { throw 'Browser case scenario failed.' }
        } finally {
            foreach ($key in $caseEnvironment.Keys) { [Environment]::SetEnvironmentVariable($key, $caseEnvironment[$key], 'Process') }
        }
    }
    Stop-Process -InputObject $worker
    $worker = $null
    if ($env:AUTOMATION_TEST_RECOVERY_BROWSER_REPORT) {
        $env:AUTOMATION_TEST_RECOVERY_FIXTURE = & $Php @Extensions tests/run-recovery-fixture.php
        if ($LASTEXITCODE -ne 0) { throw 'Run recovery fixture failed.' }
        node scripts/browser-run-recovery.cjs $baseUrl $env:AUTOMATION_TEST_RECOVERY_BROWSER_REPORT
        if ($LASTEXITCODE -ne 0) { throw 'Browser run recovery failed.' }
        & $Php @Extensions bin/automation.php work 20
        if ($LASTEXITCODE -ne 0) { throw 'Completing the recovered run failed.' }
    }
    Stop-Process -InputObject $web
    $web = $null

    $databaseFile = Join-Path $Fixture 'backup.sql'
    & $dump @client --user=automation_test --single-transaction --no-tablespaces --set-gtid-purged=OFF --hex-blob "--result-file=$databaseFile" automation_test
    if ($LASTEXITCODE -ne 0) { throw 'Backup failed.' }
    $env:MYSQL_PWD = $RootPassword
    & $mysql @client --user=root "--execute=CREATE DATABASE automation_restore CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin; GRANT ALL ON automation_restore.* TO 'automation_test'@'127.0.0.1'"
    if ($LASTEXITCODE -ne 0) { throw 'Restore target creation failed.' }
    $env:MYSQL_PWD = $oldPwd
    $imports = Start-Process -FilePath $mysql -ArgumentList ($client + @('--user=automation_test','automation_restore')) `
        -RedirectStandardInput $databaseFile -RedirectStandardError (Join-Path $Fixture 'restore.log') -PassThru -Wait -WindowStyle Hidden
    if ($imports.ExitCode -ne 0) { throw 'Restore failed.' }
    $env:AUTOMATION_MYSQL_DSN = "mysql:host=127.0.0.1;port=$Port;dbname=automation_restore;charset=utf8mb4"
    & $Php @Extensions bin/automation.php migrate
    if ($LASTEXITCODE -ne 0) { throw 'Restored schema could not be loaded.' }
    $result = $evidence | ConvertFrom-Json
    & $Php @Extensions tests/restore.php $result.run $result.receipt
    if ($LASTEXITCODE -ne 0) { throw 'Restored data failed verification.' }
    if ($env:AUTOMATION_TEST_RECOVERY_BROWSER_REPORT) {
        $recoveryRestore = & $Php @Extensions tests/run-recovery-fixture.php verify
        if ($LASTEXITCODE -ne 0) { throw 'Restored run recovery evidence failed verification.' }
        $recoveryRestore | Set-Content -LiteralPath ([IO.Path]::ChangeExtension($env:AUTOMATION_TEST_RECOVERY_BROWSER_REPORT, 'restore.json')) -Encoding utf8
        Write-Output $recoveryRestore
    }
    if ($env:AUTOMATION_TEST_CASE_BROWSER_REPORT) {
        $caseResult = Get-Content -LiteralPath $env:AUTOMATION_TEST_CASE_BROWSER_REPORT -Raw | ConvertFrom-Json
        $caseWatch = if ($caseResult.supervision.Count -gt 0) { $caseResult.supervision[0] } else { $null }
        & $Php @Extensions tests/caserestore.php $caseResult.case_id $caseResult.decision_id $caseResult.receipt_id `
            $caseResult.old_decision_id $caseResult.old_parameter_hash $caseResult.applied_parameter_hash $caseResult.persisted_round `
            $caseWatch.overdue_case $caseWatch.escalation_id
        if ($LASTEXITCODE -ne 0) { throw 'Restored case decision failed verification.' }
    }
    Write-Output $evidence
} finally {
    foreach ($child in @($worker, $web, $caseModel)) { if ($child -and !$child.HasExited) { Stop-Process -InputObject $child } }
    $env:AUTOMATION_SMOKE_TOKEN = $oldToken
    $env:AUTOMATION_TEST_RECOVERY_FIXTURE = $oldRecovery
    $env:AUTOMATION_MYSQL_DSN = $oldDsn
    $env:MYSQL_PWD = $oldPwd
    $env:AUTOMATION_CASE_MODEL_URL = $oldCaseURL
    $env:AUTOMATION_CASE_MODEL_NAME = $oldCaseName
}
