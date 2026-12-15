<?php

declare(strict_types=1);

namespace App\Core;

/**
 * One switch for the scheduling time rules:
 *  - departures from the same terminal at least 1 hour apart,
 *  - a timekeeper can log a departure only from 15 minutes before its scheduled time,
 *  - a bus's trip back is ready 1:30 after it arrives.
 *
 * Off by default (TIME_RULES=false): a bus can be sent off as soon as it is at the terminal.
 * Set TIME_RULES=true to turn all three back on.
 */
final class TimeRules
{
    public static function enabled(): bool
    {
        $v = strtolower(trim((string) (Env::get('TIME_RULES', 'false') ?? 'false')));
        return in_array($v, ['1', 'true', 'yes', 'on'], true);
    }
}
