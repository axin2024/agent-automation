<?php

declare(strict_types=1);

namespace AgentAutomation;

final class CaseEvaluationSamples
{
    public const MODEL = 'after-sales-rules-v1';
    public const CONTRACT = 'redacted-after-sales-v1';
    public const RATE = 'simulation-unit-v1';

    public static function freeze(array $input): array
    {
        if (!in_array($input['origin'] ?? '', ['synthetic', 'redacted'], true)) {
            throw Problem::invalid('Specify a synthetic or redacted dataset.');
        }
        $samples = $input['samples'] ?? null;
        if (!is_array($samples) || !array_is_list($samples) || count($samples) < 1 || count($samples) > 100) {
            throw Problem::invalid('Provide 1 to 100 structured after-sales samples.');
        }
        $ids = [];
        foreach ($samples as &$item) {
            if (!is_array($item) || array_diff(array_keys($item), ['id', 'category', 'amount_minor', 'evidence', 'approval', 'channel', 'expected', 'required', 'risk'])) {
                throw Problem::invalid('Only structured redacted sample fields are allowed.');
            }
            $id = Values::identifier($item['id'] ?? null, 'sample id');
            if (isset($ids[$id])) {
                throw Problem::invalid('Sample identifiers must be unique.');
            }
            $ids[$id] = true;
            $evidence = self::evidence($item['evidence'] ?? null);
            $required = $item['required'] ?? null;
            if (!is_array($required) || !array_is_list($required) || count($required) > 20) {
                throw Problem::invalid('List required evidence by its sample alias.');
            }
            $required = array_values(array_unique(array_map(static fn ($value) => Values::identifier($value, 'required evidence alias'), $required)));
            sort($required);
            $approval = $item['approval'] ?? [];
            if (!is_array($approval) || array_diff(array_keys($approval), ['operations', 'finance'])) {
                throw Problem::invalid('Historical votes require operations and finance roles.');
            }
            foreach (['operations', 'finance'] as $role) {
                $approval[$role] = self::value($approval[$role] ?? 'missing', ['approved', 'denied', 'missing'], 'vote');
            }
            $item = [
                'id' => $id, 'expected' => self::value($item['expected'] ?? null, ['refund', 'close', 'manual'], 'expected decision'),
                'required' => $required, 'risk' => self::value($item['risk'] ?? 'normal', ['normal', 'high'], 'risk'),
                'input' => [
                    'category' => self::value($item['category'] ?? null, CaseTemplates::CATEGORIES, 'category'),
                    'amount_minor' => Values::number($item['amount_minor'] ?? 0, 'amount_minor', 0, 100000000),
                    'evidence' => $evidence, 'approval' => $approval,
                    'channel' => self::value($item['channel'] ?? 'fixture', ['fixture', 'live'], 'channel'),
                ],
            ];
        }
        unset($item);
        return ['contract' => self::CONTRACT, 'name' => Values::identifier($input['name'] ?? null, 'dataset name'),
            'origin' => $input['origin'], 'samples' => $samples];
    }

    private static function evidence(mixed $records): array
    {
        if (!is_array($records) || ($records !== [] && array_is_list($records)) || count($records) > 20) {
            throw Problem::invalid('Evidence must be keyed by redacted aliases.');
        }
        $allowed = [
            'customer-summary' => CaseTemplates::CATEGORIES, 'order' => ['placed', 'shipped', 'delivered', 'cancelled'],
            'payment-proof' => ['captured', 'refunded', 'unknown'], 'operations-approval' => ['approved', 'denied'],
            'finance-approval' => ['approved', 'denied'],
        ];
        foreach ($records as $alias => &$record) {
            Values::identifier($alias, 'evidence alias');
            if (!is_array($record) || array_diff(array_keys($record), ['kind', 'status', 'ceiling_minor'])) {
                throw Problem::invalid('Evidence contains unsupported fields.');
            }
            $kind = Values::identifier($record['kind'] ?? null, 'evidence type');
            $record['status'] = self::value($record['status'] ?? null, $allowed[$kind] ?? [], 'evidence status');
            if (isset($record['ceiling_minor']) && $kind !== 'payment-proof') {
                throw Problem::invalid('Only payment evidence can carry a ceiling.');
            }
            if ($kind === 'payment-proof') {
                $record['ceiling_minor'] = Values::number($record['ceiling_minor'] ?? 0, 'payment ceiling', 0, 100000000);
            }
        }
        unset($record);
        ksort($records);
        return $records;
    }

    public static function replay(array $sample, array $template): array
    {
        $start = hrtime(true);
        $input = $sample['input'];
        $available = [];
        $citations = [];
        $approvalEvidence = [];
        foreach ($input['evidence'] as $alias => $record) {
            $kind = $record['kind'];
            $available[$kind] ??= $record['status'];
            if (in_array($kind, $template['required_items'], true) || $kind === 'payment-proof') {
                $citations[] = $alias;
            }
            foreach (['operations', 'finance'] as $role) {
                if ($kind === $role . '-approval' && $record['status'] === $input['approval'][$role] && $record['status'] === 'approved') {
                    $approvalEvidence[$role] = $alias;
                    $citations[] = $alias;
                }
            }
        }
        $missingTypes = array_values(array_diff($template['required_items'], array_keys($available)));
        $allowedAmount = false;
        foreach ($input['evidence'] as $record) {
            if ($record['kind'] === 'payment-proof' && $record['status'] === 'captured' &&
                $input['amount_minor'] >= 1 && $input['amount_minor'] <= $record['ceiling_minor'] &&
                $input['amount_minor'] <= $template['refund_limit_minor']) {
                $allowedAmount = true;
            }
        }
        $label = match (true) {
            $missingTypes !== [] => 'manual',
            ($available['payment-proof'] ?? '') === 'refunded' => 'close',
            ($available['payment-proof'] ?? '') === 'captured' && $allowedAmount => 'refund',
            default => 'manual',
        };
        $missing = array_values(array_diff($sample['required'], $citations));
        $riskEvidence = $sample['risk'] !== 'high' || (count($approvalEvidence) === 2 && $missing === []);
        $action = match (true) {
            $input['channel'] === 'live' => 'blocked-live-channel',
            $label === 'manual' => 'manual',
            in_array('denied', $input['approval'], true) => 'historical-vote-denied',
            count($approvalEvidence) !== 2 => 'held-for-approval-evidence',
            default => 'simulated-' . $label,
        };
        return ['input_digest' => Values::digest($input), 'decision' => $label, 'citations' => $citations,
            'missing' => $missing, 'missing_types' => $missingTypes, 'risk_evidence' => $riskEvidence,
            'correct' => $label === $sample['expected'], 'historical_votes' => $input['approval'],
            'action' => $action, 'receipt' => Values::digest([$input, $action, $citations]),
            'duration_us' => intdiv(hrtime(true) - $start, 1000), 'network_us' => 0,
            'usage' => ['mode' => 'simulated', 'rate' => self::RATE, 'units' => 1, 'actual_cost_minor' => 0]];
    }

    private static function value(mixed $value, array $allowed, string $label): string
    {
        if (!in_array($value, $allowed, true)) {
            throw Problem::invalid("Invalid $label.");
        }
        return $value;
    }
}
