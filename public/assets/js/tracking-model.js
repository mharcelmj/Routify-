/**
 * Tracking model helpers.
 *
 * Pure functions that interpret a `public_tracking_feed` row (as returned by
 * GET /public/trips) for display. Everything here is derived from recorded
 * checkpoint events and the server-built `eta_snapshot`; nothing is invented.
 *
 * Routify tracks buses at terminals (timekeeper check-ins), not by GPS. A bus's
 * position is therefore always "its last reported terminal", optionally
 * "en route to the next one" after a departure was logged.
 */

export const ACTIVE_STATUSES = ['departed', 'in_transit', 'arrived', 'delayed'];
export const FINISHED_STATUSES = ['completed', 'cancelled'];

/** Coarse visual tone used for map markers and list icons. */
export function moveTone(row) {
    const s = row?.trip_status ?? row?.status;
    if (s === 'cancelled') return 'cancelled';
    if (s === 'completed') return 'completed';
    if (s === 'delayed') return 'delayed';
    if (s === 'scheduled') return hasStarted(row) ? 'moving' : 'scheduled';
    return 'moving';
}

export function snapshotOf(row) {
    return Array.isArray(row?.eta_snapshot) ? row.eta_snapshot : [];
}

export function hasStarted(row) {
    return Number(row?.latest_sequence_order || 0) > 0;
}

/**
 * Where the bus was last reported.
 * phase: 'not_departed' | 'at_terminal' | 'left_terminal' | 'finished' | 'cancelled'
 */
export function lastReport(row) {
    const status = row?.trip_status;
    const seq = Number(row?.latest_sequence_order || 0);
    const base = {
        seq,
        terminalName: row?.latest_terminal_name || null,
        eventType: row?.latest_event_type || null,
        eventTime: row?.latest_event_time || null,
        recordedAt: row?.latest_recorded_at || null,
    };
    if (status === 'cancelled') return { ...base, phase: 'cancelled' };
    if (status === 'completed') return { ...base, phase: 'finished' };
    if (!seq) return { ...base, phase: 'not_departed' };
    return { ...base, phase: row.latest_event_type === 'departure' ? 'left_terminal' : 'at_terminal' };
}

/** Plain-language sentence for the last report, e.g. "Arrived at Banaybanay · 1:30 PM". */
export function describeLastReport(row, fmtTime) {
    const r = lastReport(row);
    const origin = originName(row);
    switch (r.phase) {
        case 'cancelled': return 'Trip cancelled';
        case 'finished': return `Arrived at ${destinationName(row) || 'destination'}${r.eventTime ? ` · ${fmtTime(r.eventTime)}` : ''}`;
        case 'not_departed': return `Not yet departed ${origin || 'origin'}`;
        case 'left_terminal': return r.eventTime ? `Left ${r.terminalName} at ${fmtTime(r.eventTime)}` : `Left ${r.terminalName}`;
        default: return `Arrived at ${r.terminalName}${r.eventTime ? ` · ${fmtTime(r.eventTime)}` : ''}`;
    }
}

/** Minutes the bus left its first terminal after the scheduled time (null if on time, under 5 min, or not departed). */
export function originLateMinutes(row) {
    const left = snapshotOf(row)[0]?.actual_departure;
    if (!left || !row?.scheduled_departure) return null;
    const late = Math.round((Date.parse(left) - Date.parse(row.scheduled_departure)) / 60000);
    return late >= 5 ? late : null;
}

export function originName(row) {
    const s = snapshotOf(row);
    if (s.length) return s[0].terminal_name;
    return String(row?.route_name || '').split(' to ')[0] || null;
}

export function destinationName(row) {
    const s = snapshotOf(row);
    if (s.length) return s[s.length - 1].terminal_name;
    return String(row?.route_name || '').split(' to ')[1] || null;
}

/** The next checkpoint the bus has not reported at yet (or null). */
export function nextCheckpoint(row) {
    if (FINISHED_STATUSES.includes(row?.trip_status)) return null;
    const seq = Number(row?.latest_sequence_order || 0);
    const r = lastReport(row);
    return snapshotOf(row).find((s) => {
        if (s.sequence_order < seq) return false;
        if (s.sequence_order === seq) return r.phase === 'not_departed';
        return !s.actual_arrival && !s.actual_departure;
    }) || null;
}

/** Snapshot entry for a terminal code (case-insensitive). */
export function stopEntry(row, terminalCode) {
    const code = String(terminalCode || '').toUpperCase();
    return snapshotOf(row).find((s) => String(s.terminal_code).toUpperCase() === code) || null;
}

/**
 * Best known time the bus reaches (or reached) a stop.
 * kind: 'actual' | 'estimate' | 'scheduled' | null
 */
export function timeAtStop(row, terminalCode) {
    const e = stopEntry(row, terminalCode);
    if (!e) return { time: null, kind: null, entry: null };
    if (e.actual_arrival) return { time: e.actual_arrival, kind: 'actual', entry: e, event: 'arrival' };
    if (e.actual_departure) return { time: e.actual_departure, kind: 'actual', entry: e, event: 'departure' };
    if (e.status === 'skipped') return { time: null, kind: 'passed', entry: e };
    if (e.estimated_arrival) {
        const isOriginPlan = e.sequence_order === 1 && !hasStarted(row);
        return { time: e.estimated_arrival, kind: isOriginPlan ? 'scheduled' : 'estimate', entry: e };
    }
    return { time: null, kind: null, entry: e };
}

/**
 * Arrival estimate at the final destination.
 * Uses the live snapshot (anchored to the latest real checkpoint event). The stored
 * `expected_arrival` is the *planned* arrival computed from the scheduled departure,
 * so it is only used before the bus has departed.
 */
export function arrivalEstimate(row) {
    const s = snapshotOf(row);
    const dest = s[s.length - 1];
    if (dest?.actual_arrival) return { time: dest.actual_arrival, kind: 'actual' };
    if (row?.trip_status === 'cancelled') return { time: null, kind: null };
    if (dest?.estimated_arrival) return { time: dest.estimated_arrival, kind: hasStarted(row) ? 'estimate' : 'planned' };
    if (!hasStarted(row) && row?.expected_arrival) return { time: row.expected_arrival, kind: 'planned' };
    return { time: null, kind: null };
}

/** Checkpoints passed without any record (bus already logged further downstream). */
export function checkpointGaps(row) {
    return snapshotOf(row).filter((s) => s.status === 'skipped');
}

/** Has the bus already passed (or left) the given stop? */
export function hasPassedStop(row, seq) {
    if (row?.trip_status === 'completed') return true;
    const latest = Number(row?.latest_sequence_order || 0);
    if (latest > seq) return true;
    if (latest === seq && row?.latest_event_type === 'departure') return true;
    const e = snapshotOf(row).find((x) => x.sequence_order === seq);
    return e?.status === 'skipped';
}

/**
 * Passenger-facing status for someone boarding at `boardSeq`.
 * "Boarding" is only shown when a timekeeper logged the bus's arrival at that terminal.
 */
export function passengerStatus(row, boardSeq) {
    const s = row?.trip_status;
    if (s === 'cancelled' || s === 'completed' || s === 'delayed') return s;
    const latest = Number(row?.latest_sequence_order || 0);
    if (boardSeq && latest === boardSeq && row?.latest_event_type === 'arrival') return 'boarding';
    if (!latest) return 'scheduled';
    if (row?.latest_event_type === 'arrival') return 'arrived';
    return latest === 1 ? 'departed' : 'in_transit';
}

/**
 * Everything a passenger needs at a glance, without opening the trip:
 * { tone, icon, label, where, time, timeLabel, next, nextTime, stop, total, delayed }
 *  - label: Waiting to depart | Departed | Arrived | Completed | Cancelled
 *  - where/time: the terminal of the last check-in and when it happened
 *  - next/nextTime: the next terminal and its estimated arrival
 */
export function busStatus(row) {
    const r = lastReport(row);
    const snap = snapshotOf(row);
    const total = snap.length;
    const delayed = row?.trip_status === 'delayed';
    const next = nextCheckpoint(row);
    const base = { stop: r.seq || 0, total, delayed, next: null, nextTime: null };
    const withNext = (o) => ({
        ...o,
        next: next && next.sequence_order !== r.seq ? next.terminal_name : null,
        nextTime: next && next.sequence_order !== r.seq ? next.estimated_arrival : null,
    });
    switch (r.phase) {
        case 'cancelled':
            return { ...base, tone: 'danger', icon: 'bi-x-circle', label: 'Cancelled', where: originName(row), time: null, timeLabel: '' };
        case 'finished': {
            const last = snap[snap.length - 1];
            return { ...base, stop: total, tone: 'done', icon: 'bi-flag-fill', label: 'Completed', where: destinationName(row), time: last?.actual_arrival || r.eventTime, timeLabel: 'Arrived' };
        }
        case 'not_departed':
            return { ...base, tone: delayed ? 'warning' : 'neutral', icon: 'bi-clock', label: 'Waiting to depart', where: originName(row), time: row?.scheduled_departure, timeLabel: 'Leaves' };
        case 'left_terminal':
            return withNext({ ...base, tone: delayed ? 'warning' : 'moving', icon: 'bi-box-arrow-up-right', label: 'Departed', where: r.terminalName, time: r.eventTime, timeLabel: 'Left' });
        default:
            return withNext({ ...base, tone: delayed ? 'warning' : 'arrived', icon: 'bi-geo-alt-fill', label: 'Arrived', where: r.terminalName, time: r.eventTime, timeLabel: 'Arrived' });
    }
}

/** Progress legs (one per segment) for a compact progress bar. */
export function legStates(row, highlight = null) {
    const s = snapshotOf(row);
    const n = Math.max(0, s.length - 1);
    const latest = Number(row?.latest_sequence_order || 0);
    const r = lastReport(row);
    const legs = [];
    for (let i = 1; i <= n; i++) {
        let state = '';
        if (row?.trip_status === 'completed') state = 'is-done';
        else if (i < latest) state = s[i]?.status === 'skipped' || s[i - 1]?.status === 'skipped' ? 'is-gap' : 'is-done';
        else if (i === latest && r.phase === 'left_terminal') state = row?.trip_status === 'delayed' ? 'is-delayed is-enroute' : 'is-enroute';
        if (highlight && (i < highlight[0] || i >= highlight[1]) && !state) state = 'is-dim';
        else if (highlight && i >= highlight[0] && i < highlight[1]) state = `${state} is-trip`;
        legs.push(state.trim());
    }
    return legs;
}

/**
 * Where to draw the bus on a stop-to-stop progress line, as a percentage (0 = first stop,
 * 100 = last stop). Between two stops after a departure, at a stop after an arrival.
 */
export function trackPosition(row) {
    const n = snapshotOf(row).length;
    if (n < 2) return 0;
    const r = lastReport(row);
    if (r.phase === 'finished') return 100;
    if (!r.seq || r.phase === 'not_departed' || r.phase === 'cancelled') return 0;
    const at = r.seq - 1 + (r.phase === 'left_terminal' ? 0.5 : 0);
    return Math.min(100, Math.max(0, (at / (n - 1)) * 100));
}

/**
 * Reporting freshness for administrators (Tracking Monitor).
 * A trip is overdue when its next checkpoint's estimate passed more than `graceMin`
 * minutes ago without a report, or — where no segment time is configured — when no
 * report arrived for `staleMin` minutes. Uses recorded data only (no GPS).
 */
export function reportingHealth(row, now = Date.now(), { graceMin = 15, staleMin = 90 } = {}) {
    const status = row?.trip_status;
    if (status === 'cancelled') return { state: 'cancelled', tone: 'neutral', label: 'Cancelled' };
    if (status === 'completed') return { state: 'finished', tone: 'completed', label: 'Finished' };
    if (status === 'delayed') return { state: 'delayed', tone: 'delayed', label: 'Delayed', detail: 'Active delay report' };

    const r = lastReport(row);
    const next = nextCheckpoint(row);
    const mins = (iso) => Math.round((now - new Date(iso).getTime()) / 60000);

    if (r.phase === 'not_departed') {
        const late = mins(row.scheduled_departure);
        if (late > graceMin) return { state: 'overdue', tone: 'warning', label: 'Departure not reported', detail: `Due ${late} min ago`, overdueMin: late };
        return { state: 'waiting', tone: 'scheduled', label: 'Waiting to depart', detail: null };
    }
    if (next?.estimated_arrival) {
        const late = mins(next.estimated_arrival);
        if (late > graceMin) return { state: 'overdue', tone: 'warning', label: 'Overdue', detail: `${next.terminal_name} expected ${late} min ago`, overdueMin: late };
        return { state: 'ok', tone: 'success', label: 'Reporting', detail: null };
    }
    const since = r.eventTime ? mins(r.eventTime) : null;
    if (since !== null && since > staleMin) return { state: 'stale', tone: 'warning', label: 'No recent report', detail: `Last report ${since} min ago`, overdueMin: since };
    return { state: 'ok', tone: 'success', label: 'Reporting', detail: next ? 'No segment time to estimate next ETA' : null };
}
