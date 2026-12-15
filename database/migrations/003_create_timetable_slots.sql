-- ============================================================================
-- Default timetable: the trips every operating day starts from.
-- Each row is one departure (route, time of day, bus, driver). The automatic
-- daily schedule creates that day's trips from the active rows; admins can
-- still change a single day's trips, which last only that day.
--
-- The app also creates this table itself on first use (TimetableRepository),
-- so running this file by hand is optional.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.timetable_slots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    route_id UUID NOT NULL REFERENCES public.routes(id) ON DELETE CASCADE,
    departure_time TIME NOT NULL,
    bus_id UUID NOT NULL REFERENCES public.buses(id) ON DELETE CASCADE,
    driver_id UUID NOT NULL REFERENCES public.drivers(id) ON DELETE CASCADE,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_timetable_slots_time ON public.timetable_slots (departure_time);
ALTER TABLE public.timetable_slots ENABLE ROW LEVEL SECURITY;
