<?php

declare(strict_types=1);

namespace App\Repositories;

use PDO;

/**
 * Default timetable rows (public.timetable_slots). The table is created on first use, so a
 * deployment needs no manual migration (see database/migrations/003_create_timetable_slots.sql).
 */
final class TimetableRepository
{
    private static bool $ready = false;

    public function __construct(private readonly PDO $db)
    {
    }

    public function ensureTable(): void
    {
        if (self::$ready) {
            return;
        }
        $exists = $this->db->query("SELECT to_regclass('public.timetable_slots') IS NOT NULL")->fetchColumn();
        if (!$exists) {
            $this->db->exec(
                'CREATE TABLE IF NOT EXISTS public.timetable_slots (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    route_id UUID NOT NULL REFERENCES public.routes(id) ON DELETE CASCADE,
                    departure_time TIME NOT NULL,
                    bus_id UUID NOT NULL REFERENCES public.buses(id) ON DELETE CASCADE,
                    driver_id UUID NOT NULL REFERENCES public.drivers(id) ON DELETE CASCADE,
                    is_active BOOLEAN NOT NULL DEFAULT true,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )'
            );
            $this->db->exec('CREATE INDEX IF NOT EXISTS idx_timetable_slots_time ON public.timetable_slots (departure_time)');
            $this->db->exec('ALTER TABLE public.timetable_slots ENABLE ROW LEVEL SECURITY');
        }
        self::$ready = true;
    }

    /** @return list<array<string, mixed>> */
    public function listAll(bool $activeOnly = false): array
    {
        $this->ensureTable();
        $sql = "SELECT s.id, s.route_id, to_char(s.departure_time, 'HH24:MI') AS departure_time, s.bus_id, s.driver_id, s.is_active,
                       r.route_code, r.name AS route_name, r.is_active AS route_active,
                       ot.name AS origin_name, dt.name AS destination_name,
                       ot.id AS origin_id, dt.id AS destination_id,
                       b.bus_number, b.plate_number, b.is_active AS bus_active, b.status AS bus_status,
                       d.full_name AS driver_name, d.is_active AS driver_active
                FROM public.timetable_slots s
                JOIN public.routes r ON r.id = s.route_id
                JOIN public.route_terminals o ON o.route_id = r.id AND o.sequence_order = 1
                JOIN public.terminals ot ON ot.id = o.terminal_id
                JOIN public.route_terminals de ON de.route_id = r.id
                     AND de.sequence_order = (SELECT MAX(sequence_order) FROM public.route_terminals WHERE route_id = r.id)
                JOIN public.terminals dt ON dt.id = de.terminal_id
                JOIN public.buses b ON b.id = s.bus_id
                JOIN public.drivers d ON d.id = s.driver_id"
            . ($activeOnly ? ' WHERE s.is_active = true' : '')
            . ' ORDER BY s.departure_time, r.route_code, b.bus_number';
        return array_map([$this, 'shape'], $this->db->query($sql)->fetchAll(PDO::FETCH_ASSOC));
    }

    /** @return array<string, mixed>|null */
    public function findById(string $id): ?array
    {
        foreach ($this->listAll() as $row) {
            if ($row['id'] === $id) {
                return $row;
            }
        }
        return null;
    }

    public function count(): int
    {
        $this->ensureTable();
        return (int) $this->db->query('SELECT COUNT(*) FROM public.timetable_slots')->fetchColumn();
    }

    /** @param array{route_id: string, departure_time: string, bus_id: string, driver_id: string, is_active: bool} $data */
    public function create(array $data): string
    {
        $this->ensureTable();
        $stmt = $this->db->prepare(
            'INSERT INTO public.timetable_slots (route_id, departure_time, bus_id, driver_id, is_active)
             VALUES (CAST(:r AS UUID), CAST(:t AS TIME), CAST(:b AS UUID), CAST(:d AS UUID), :a) RETURNING id'
        );
        $stmt->execute([
            ':r' => $data['route_id'], ':t' => $data['departure_time'], ':b' => $data['bus_id'],
            ':d' => $data['driver_id'], ':a' => $data['is_active'] ? 'true' : 'false',
        ]);
        return (string) $stmt->fetchColumn();
    }

    /** @param array{route_id: string, departure_time: string, bus_id: string, driver_id: string, is_active: bool} $data */
    public function update(string $id, array $data): void
    {
        $this->ensureTable();
        $this->db->prepare(
            'UPDATE public.timetable_slots
             SET route_id = CAST(:r AS UUID), departure_time = CAST(:t AS TIME), bus_id = CAST(:b AS UUID),
                 driver_id = CAST(:d AS UUID), is_active = :a, updated_at = NOW()
             WHERE id = CAST(:id AS UUID)'
        )->execute([
            ':r' => $data['route_id'], ':t' => $data['departure_time'], ':b' => $data['bus_id'],
            ':d' => $data['driver_id'], ':a' => $data['is_active'] ? 'true' : 'false', ':id' => $id,
        ]);
    }

    public function delete(string $id): void
    {
        $this->ensureTable();
        $this->db->prepare('DELETE FROM public.timetable_slots WHERE id = CAST(:id AS UUID)')->execute([':id' => $id]);
    }

    /** @return array<string, mixed> */
    private function shape(array $r): array
    {
        return [
            'id' => (string) $r['id'],
            'departure_time' => (string) $r['departure_time'],
            'is_active' => (bool) $r['is_active'],
            'route' => [
                'id' => (string) $r['route_id'],
                'route_code' => (string) $r['route_code'],
                'name' => (string) $r['route_name'],
                'is_active' => (bool) $r['route_active'],
                'origin_terminal' => ['id' => (string) $r['origin_id'], 'name' => (string) $r['origin_name']],
                'destination_terminal' => ['id' => (string) $r['destination_id'], 'name' => (string) $r['destination_name']],
            ],
            'bus' => [
                'id' => (string) $r['bus_id'],
                'bus_number' => (string) $r['bus_number'],
                'plate_number' => (string) $r['plate_number'],
                'is_active' => (bool) $r['bus_active'] && $r['bus_status'] === 'active',
            ],
            'driver' => [
                'id' => (string) $r['driver_id'],
                'full_name' => (string) $r['driver_name'],
                'is_active' => (bool) $r['driver_active'],
            ],
        ];
    }
}
