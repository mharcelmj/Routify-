-- ============================================================================
-- Migration 001: Core Schema
-- Davao-Mati Bus Tracking and Dispatch Management System
-- Matches live Supabase migration: 20261213065216_create_core_schema
-- ============================================================================

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 1. users (Admin and Timekeeper accounts; Public/Commuter requires no login)
-- ----------------------------------------------------------------------------
CREATE TABLE public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name TEXT NOT NULL CHECK (char_length(trim(full_name)) > 0),
    username TEXT NOT NULL CHECK (char_length(trim(username)) >= 3),
    email TEXT NOT NULL CHECK (char_length(trim(email)) > 3),
    password_hash TEXT NOT NULL CHECK (char_length(password_hash) >= 20),
    role TEXT NOT NULL CHECK (role IN ('admin', 'timekeeper')),
    is_active BOOLEAN NOT NULL DEFAULT true,
    must_change_password BOOLEAN NOT NULL DEFAULT false,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_users_username_lower ON public.users (LOWER(TRIM(username)));
CREATE UNIQUE INDEX uq_users_email_lower ON public.users (LOWER(TRIM(email)));
CREATE INDEX idx_users_role_active ON public.users (role, is_active);

CREATE TRIGGER trg_users_updated_at
BEFORE UPDATE ON public.users
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. terminals (Checkpoints along Davao-Mati routes)
-- ----------------------------------------------------------------------------
CREATE TABLE public.terminals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code TEXT NOT NULL CHECK (char_length(trim(code)) > 0),
    name TEXT NOT NULL CHECK (char_length(trim(name)) > 0),
    location TEXT,
    description TEXT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_terminals_code_lower ON public.terminals (LOWER(TRIM(code)));
CREATE UNIQUE INDEX uq_terminals_name_lower ON public.terminals (LOWER(TRIM(name)));
CREATE INDEX idx_terminals_active ON public.terminals (is_active);

CREATE TRIGGER trg_terminals_updated_at
BEFORE UPDATE ON public.terminals
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. timekeeper_assignments (Strict 1-to-1 active assignment per terminal/user)
-- ----------------------------------------------------------------------------
CREATE TABLE public.timekeeper_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    unassigned_at TIMESTAMPTZ,
    is_active BOOLEAN NOT NULL DEFAULT true,
    assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((is_active = true AND unassigned_at IS NULL) OR (is_active = false))
);

CREATE UNIQUE INDEX uq_active_timekeeper_per_terminal
    ON public.timekeeper_assignments (terminal_id)
    WHERE is_active = true;

CREATE UNIQUE INDEX uq_active_terminal_per_timekeeper
    ON public.timekeeper_assignments (user_id)
    WHERE is_active = true;

CREATE INDEX idx_tk_assignments_user_id ON public.timekeeper_assignments (user_id);
CREATE INDEX idx_tk_assignments_terminal_id ON public.timekeeper_assignments (terminal_id);
CREATE INDEX idx_tk_assignments_assigned_by ON public.timekeeper_assignments (assigned_by);

CREATE TRIGGER trg_tk_assignments_updated_at
BEFORE UPDATE ON public.timekeeper_assignments
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.validate_timekeeper_assignment()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_role TEXT;
    v_active BOOLEAN;
BEGIN
    SELECT role, is_active INTO v_role, v_active
    FROM public.users
    WHERE id = NEW.user_id;

    IF v_role IS NULL OR v_role <> 'timekeeper' THEN
        RAISE EXCEPTION 'Only users with role "timekeeper" can be assigned to a terminal.';
    END IF;

    IF NEW.is_active = true AND v_active = false THEN
        RAISE EXCEPTION 'Cannot assign an inactive timekeeper account to a terminal.';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_validate_timekeeper_assignment
BEFORE INSERT OR UPDATE ON public.timekeeper_assignments
FOR EACH ROW EXECUTE FUNCTION public.validate_timekeeper_assignment();

-- ----------------------------------------------------------------------------
-- 4. buses
-- ----------------------------------------------------------------------------
CREATE TABLE public.buses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bus_number TEXT NOT NULL CHECK (char_length(trim(bus_number)) > 0),
    plate_number TEXT NOT NULL CHECK (char_length(trim(plate_number)) > 0),
    bus_type TEXT NOT NULL CHECK (bus_type IN ('ac', 'non_ac')),
    seat_capacity SMALLINT CHECK (seat_capacity IS NULL OR seat_capacity > 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive')),
    is_active BOOLEAN NOT NULL DEFAULT true,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_buses_bus_number_lower ON public.buses (LOWER(TRIM(bus_number)));
CREATE UNIQUE INDEX uq_buses_plate_number_lower ON public.buses (LOWER(TRIM(plate_number)));
CREATE INDEX idx_buses_active_type ON public.buses (is_active, bus_type);

CREATE TRIGGER trg_buses_updated_at
BEFORE UPDATE ON public.buses
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. drivers
-- ----------------------------------------------------------------------------
CREATE TABLE public.drivers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name TEXT NOT NULL CHECK (char_length(trim(full_name)) > 0),
    license_number TEXT NOT NULL CHECK (char_length(trim(license_number)) > 0),
    contact_number TEXT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_drivers_license_lower ON public.drivers (LOWER(TRIM(license_number)));
CREATE INDEX idx_drivers_active ON public.drivers (is_active);

CREATE TRIGGER trg_drivers_updated_at
BEFORE UPDATE ON public.drivers
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 6. routes
-- ----------------------------------------------------------------------------
CREATE TABLE public.routes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    route_code TEXT NOT NULL CHECK (char_length(trim(route_code)) > 0),
    name TEXT NOT NULL CHECK (char_length(trim(name)) > 0),
    direction TEXT NOT NULL CHECK (char_length(trim(direction)) > 0),
    origin_terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    destination_terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (origin_terminal_id <> destination_terminal_id)
);

CREATE UNIQUE INDEX uq_routes_code_lower ON public.routes (LOWER(TRIM(route_code)));
CREATE INDEX idx_routes_active ON public.routes (is_active);
CREATE INDEX idx_routes_origin ON public.routes (origin_terminal_id);
CREATE INDEX idx_routes_destination ON public.routes (destination_terminal_id);

CREATE TRIGGER trg_routes_updated_at
BEFORE UPDATE ON public.routes
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 7. route_terminals (Ordered checkpoints per route)
-- ----------------------------------------------------------------------------
CREATE TABLE public.route_terminals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    route_id UUID NOT NULL REFERENCES public.routes(id) ON DELETE CASCADE,
    terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    sequence_order SMALLINT NOT NULL CHECK (sequence_order >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (route_id, sequence_order),
    UNIQUE (route_id, terminal_id)
);

CREATE INDEX idx_route_terminals_terminal_id ON public.route_terminals (terminal_id);

CREATE TRIGGER trg_route_terminals_updated_at
BEFORE UPDATE ON public.route_terminals
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 8. route_segments (Adjacent checkpoint pairs with admin-configurable ETA)
-- ----------------------------------------------------------------------------
CREATE TABLE public.route_segments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    route_id UUID NOT NULL REFERENCES public.routes(id) ON DELETE CASCADE,
    from_terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    to_terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    segment_order SMALLINT NOT NULL CHECK (segment_order >= 1),
    estimated_duration_minutes SMALLINT CHECK (
        estimated_duration_minutes IS NULL OR estimated_duration_minutes > 0
    ),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (from_terminal_id <> to_terminal_id),
    UNIQUE (route_id, segment_order),
    UNIQUE (route_id, from_terminal_id, to_terminal_id)
);

CREATE INDEX idx_route_segments_from_terminal ON public.route_segments (from_terminal_id);
CREATE INDEX idx_route_segments_to_terminal ON public.route_segments (to_terminal_id);

CREATE TRIGGER trg_route_segments_updated_at
BEFORE UPDATE ON public.route_segments
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 9. daily_dispatches (Bus operating day container)
-- ----------------------------------------------------------------------------
CREATE TABLE public.daily_dispatches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bus_id UUID NOT NULL REFERENCES public.buses(id) ON DELETE RESTRICT,
    operating_date DATE NOT NULL,
    default_driver_id UUID REFERENCES public.drivers(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled')),
    remarks TEXT,
    created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_active_dispatch_bus_date
    ON public.daily_dispatches (bus_id, operating_date)
    WHERE status <> 'cancelled';

CREATE INDEX idx_daily_dispatches_date ON public.daily_dispatches (operating_date);
CREATE INDEX idx_daily_dispatches_bus_id ON public.daily_dispatches (bus_id);
CREATE INDEX idx_daily_dispatches_driver_id ON public.daily_dispatches (default_driver_id);
CREATE INDEX idx_daily_dispatches_created_by ON public.daily_dispatches (created_by);

CREATE TRIGGER trg_daily_dispatches_updated_at
BEFORE UPDATE ON public.daily_dispatches
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 10. trips (Individual directional legs under a daily_dispatch)
-- ----------------------------------------------------------------------------
CREATE TABLE public.trips (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    daily_dispatch_id UUID NOT NULL REFERENCES public.daily_dispatches(id) ON DELETE RESTRICT,
    route_id UUID NOT NULL REFERENCES public.routes(id) ON DELETE RESTRICT,
    trip_code TEXT NOT NULL CHECK (char_length(trim(trip_code)) > 0),
    scheduled_departure TIMESTAMPTZ NOT NULL,
    expected_arrival TIMESTAMPTZ,
    actual_departure TIMESTAMPTZ,
    actual_arrival TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'scheduled' CHECK (
        status IN (
            'scheduled',
            'departed',
            'in_transit',
            'arrived',
            'completed',
            'delayed',
            'cancelled'
        )
    ),
    latest_terminal_id UUID REFERENCES public.terminals(id) ON DELETE RESTRICT,
    cancellation_reason TEXT,
    cancelled_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    cancelled_at TIMESTAMPTZ,
    created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (expected_arrival IS NULL OR expected_arrival > scheduled_departure),
    CHECK (
        status <> 'cancelled'
        OR (cancellation_reason IS NOT NULL AND char_length(trim(cancellation_reason)) > 0)
    )
);

CREATE UNIQUE INDEX uq_trips_code_lower ON public.trips (LOWER(TRIM(trip_code)));
CREATE INDEX idx_trips_dispatch_id ON public.trips (daily_dispatch_id);
CREATE INDEX idx_trips_route_id ON public.trips (route_id);
CREATE INDEX idx_trips_status_sched ON public.trips (status, scheduled_departure);
CREATE INDEX idx_trips_latest_terminal ON public.trips (latest_terminal_id);
CREATE INDEX idx_trips_cancelled_by ON public.trips (cancelled_by);
CREATE INDEX idx_trips_created_by ON public.trips (created_by);

CREATE TRIGGER trg_trips_updated_at
BEFORE UPDATE ON public.trips
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.prevent_bus_trip_schedule_overlap()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_bus_id UUID;
    v_conflict_exists BOOLEAN;
BEGIN
    IF NEW.status = 'cancelled' THEN
        RETURN NEW;
    END IF;

    SELECT bus_id INTO v_bus_id
    FROM public.daily_dispatches
    WHERE id = NEW.daily_dispatch_id;

    SELECT EXISTS (
        SELECT 1
        FROM public.trips t
        JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
        WHERE d.bus_id = v_bus_id
          AND t.id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
          AND t.status NOT IN ('cancelled', 'completed')
          AND (
              t.scheduled_departure = NEW.scheduled_departure
              OR (
                  NEW.expected_arrival IS NOT NULL
                  AND t.expected_arrival IS NOT NULL
                  AND NEW.scheduled_departure < t.expected_arrival
                  AND t.scheduled_departure < NEW.expected_arrival
              )
          )
    ) INTO v_conflict_exists;

    IF v_conflict_exists THEN
        RAISE EXCEPTION 'Conflicting trip schedule detected for this bus.';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_prevent_bus_trip_schedule_overlap
BEFORE INSERT OR UPDATE OF daily_dispatch_id, scheduled_departure, expected_arrival, status
ON public.trips
FOR EACH ROW EXECUTE FUNCTION public.prevent_bus_trip_schedule_overlap();

-- ----------------------------------------------------------------------------
-- 11. trip_personnel (Driver assignments per trip; no conductor role)
-- ----------------------------------------------------------------------------
CREATE TABLE public.trip_personnel (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trip_id UUID NOT NULL REFERENCES public.trips(id) ON DELETE CASCADE,
    driver_id UUID NOT NULL REFERENCES public.drivers(id) ON DELETE RESTRICT,
    assignment_role TEXT NOT NULL DEFAULT 'primary_driver' CHECK (
        assignment_role IN ('primary_driver', 'relief_driver')
    ),
    assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (trip_id, driver_id)
);

CREATE UNIQUE INDEX uq_primary_driver_per_trip
    ON public.trip_personnel (trip_id)
    WHERE assignment_role = 'primary_driver';

CREATE INDEX idx_trip_personnel_driver_id ON public.trip_personnel (driver_id);
CREATE INDEX idx_trip_personnel_assigned_by ON public.trip_personnel (assigned_by);

CREATE TRIGGER trg_trip_personnel_updated_at
BEFORE UPDATE ON public.trip_personnel
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 12. tracking_updates (Checkpoint Arrival / Departure events)
-- ----------------------------------------------------------------------------
CREATE TABLE public.tracking_updates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trip_id UUID NOT NULL REFERENCES public.trips(id) ON DELETE RESTRICT,
    terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL CHECK (event_type IN ('arrival', 'departure')),
    event_time TIMESTAMPTZ NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_delayed_submission BOOLEAN NOT NULL DEFAULT false,
    delay_reason TEXT,
    recorded_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    has_been_corrected BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (trip_id, terminal_id, event_type),
    CHECK (
        NOT is_delayed_submission
        OR (delay_reason IS NOT NULL AND char_length(trim(delay_reason)) > 0)
    )
);

CREATE INDEX idx_tracking_updates_trip_time ON public.tracking_updates (trip_id, event_time);
CREATE INDEX idx_tracking_updates_terminal_time ON public.tracking_updates (terminal_id, recorded_at DESC);
CREATE INDEX idx_tracking_updates_recorded_by ON public.tracking_updates (recorded_by);
CREATE INDEX idx_tracking_updates_delayed ON public.tracking_updates (is_delayed_submission)
    WHERE is_delayed_submission = true;

CREATE TRIGGER trg_tracking_updates_updated_at
BEFORE UPDATE ON public.tracking_updates
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.validate_tracking_update_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_route_id UUID;
    v_trip_status TEXT;
    v_seq SMALLINT;
    v_max_seq SMALLINT;
    v_arrival_time TIMESTAMPTZ;
BEGIN
    SELECT route_id, status INTO v_route_id, v_trip_status
    FROM public.trips
    WHERE id = NEW.trip_id;

    IF v_route_id IS NULL THEN
        RAISE EXCEPTION 'Referenced trip does not exist.';
    END IF;

    IF v_trip_status IN ('cancelled', 'completed') THEN
        RAISE EXCEPTION 'Cannot record normal tracking updates for a % trip.', v_trip_status;
    END IF;

    SELECT sequence_order INTO v_seq
    FROM public.route_terminals
    WHERE route_id = v_route_id AND terminal_id = NEW.terminal_id;

    IF v_seq IS NULL THEN
        RAISE EXCEPTION 'Terminal does not belong to the route of this trip.';
    END IF;

    SELECT MAX(sequence_order) INTO v_max_seq
    FROM public.route_terminals
    WHERE route_id = v_route_id;

    IF NEW.event_type = 'departure' THEN
        IF v_seq = v_max_seq THEN
            RAISE EXCEPTION 'Cannot record a departure at the final destination terminal.';
        END IF;

        IF v_seq > 1 THEN
            SELECT event_time INTO v_arrival_time
            FROM public.tracking_updates
            WHERE trip_id = NEW.trip_id
              AND terminal_id = NEW.terminal_id
              AND event_type = 'arrival';

            IF v_arrival_time IS NULL THEN
                RAISE EXCEPTION 'Arrival must be recorded before departure at this terminal.';
            END IF;

            IF NEW.event_time < v_arrival_time THEN
                RAISE EXCEPTION 'Departure event_time cannot be earlier than arrival event_time.';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_validate_tracking_update_insert
BEFORE INSERT ON public.tracking_updates
FOR EACH ROW EXECUTE FUNCTION public.validate_tracking_update_insert();

-- ----------------------------------------------------------------------------
-- 13. tracking_correction_requests
-- ----------------------------------------------------------------------------
CREATE TABLE public.tracking_correction_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tracking_update_id UUID NOT NULL REFERENCES public.tracking_updates(id) ON DELETE RESTRICT,
    requested_event_time TIMESTAMPTZ NOT NULL,
    reason TEXT NOT NULL CHECK (char_length(trim(reason)) > 0),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    requested_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    review_notes TEXT,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_correction_requests_tracking_id ON public.tracking_correction_requests (tracking_update_id);
CREATE INDEX idx_correction_requests_status ON public.tracking_correction_requests (status);
CREATE INDEX idx_correction_requests_requested_by ON public.tracking_correction_requests (requested_by);
CREATE INDEX idx_correction_requests_reviewed_by ON public.tracking_correction_requests (reviewed_by);

CREATE TRIGGER trg_correction_requests_updated_at
BEFORE UPDATE ON public.tracking_correction_requests
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 14. tracking_update_revisions (Append-only audit trail for corrections)
-- ----------------------------------------------------------------------------
CREATE TABLE public.tracking_update_revisions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tracking_update_id UUID NOT NULL REFERENCES public.tracking_updates(id) ON DELETE RESTRICT,
    correction_request_id UUID REFERENCES public.tracking_correction_requests(id) ON DELETE SET NULL,
    revision_number INTEGER NOT NULL CHECK (revision_number >= 1),
    original_event_type TEXT NOT NULL CHECK (original_event_type IN ('arrival', 'departure')),
    original_event_time TIMESTAMPTZ NOT NULL,
    original_is_delayed_submission BOOLEAN NOT NULL,
    original_delay_reason TEXT,
    corrected_event_type TEXT NOT NULL CHECK (corrected_event_type IN ('arrival', 'departure')),
    corrected_event_time TIMESTAMPTZ NOT NULL,
    corrected_is_delayed_submission BOOLEAN NOT NULL,
    corrected_delay_reason TEXT,
    correction_reason TEXT NOT NULL CHECK (char_length(trim(correction_reason)) > 0),
    corrected_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    corrected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tracking_update_id, revision_number)
);

CREATE INDEX idx_tracking_revisions_update_id ON public.tracking_update_revisions (tracking_update_id);
CREATE INDEX idx_tracking_revisions_request_id ON public.tracking_update_revisions (correction_request_id);
CREATE INDEX idx_tracking_revisions_corrected_by ON public.tracking_update_revisions (corrected_by);

CREATE OR REPLACE FUNCTION public.prevent_revision_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION 'tracking_update_revisions is append-only and cannot be modified or deleted.';
END;
$$;

CREATE TRIGGER trg_prevent_revision_mutation
BEFORE UPDATE OR DELETE ON public.tracking_update_revisions
FOR EACH ROW EXECUTE FUNCTION public.prevent_revision_mutation();

-- ----------------------------------------------------------------------------
-- 15. delay_reports
-- ----------------------------------------------------------------------------
CREATE TABLE public.delay_reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trip_id UUID NOT NULL REFERENCES public.trips(id) ON DELETE RESTRICT,
    terminal_id UUID REFERENCES public.terminals(id) ON DELETE RESTRICT,
    reported_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    estimated_delay_minutes SMALLINT CHECK (
        estimated_delay_minutes IS NULL OR estimated_delay_minutes > 0
    ),
    reason TEXT NOT NULL CHECK (char_length(trim(reason)) > 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
    reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    resolved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_delay_reports_trip_id ON public.delay_reports (trip_id);
CREATE INDEX idx_delay_reports_terminal_id ON public.delay_reports (terminal_id);
CREATE INDEX idx_delay_reports_reported_by ON public.delay_reports (reported_by);
CREATE INDEX idx_delay_reports_resolved_by ON public.delay_reports (resolved_by);
CREATE INDEX idx_delay_reports_status ON public.delay_reports (status);

CREATE TRIGGER trg_delay_reports_updated_at
BEFORE UPDATE ON public.delay_reports
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 16. announcements
-- ----------------------------------------------------------------------------
CREATE TABLE public.announcements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL CHECK (char_length(trim(title)) > 0),
    content TEXT NOT NULL CHECK (char_length(trim(content)) > 0),
    category TEXT NOT NULL CHECK (
        category IN (
            'general_announcement',
            'delayed_trip',
            'cancelled_trip',
            'schedule_change',
            'route_change',
            'service_advisory'
        )
    ),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    route_id UUID REFERENCES public.routes(id) ON DELETE SET NULL,
    trip_id UUID REFERENCES public.trips(id) ON DELETE SET NULL,
    published_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_announcements_status_pub ON public.announcements (status, published_at DESC);
CREATE INDEX idx_announcements_category ON public.announcements (category);
CREATE INDEX idx_announcements_route_id ON public.announcements (route_id);
CREATE INDEX idx_announcements_trip_id ON public.announcements (trip_id);
CREATE INDEX idx_announcements_created_by ON public.announcements (created_by);
CREATE INDEX idx_announcements_updated_by ON public.announcements (updated_by);

CREATE TRIGGER trg_announcements_updated_at
BEFORE UPDATE ON public.announcements
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 17. activity_logs
-- ----------------------------------------------------------------------------
CREATE TABLE public.activity_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    action TEXT NOT NULL CHECK (char_length(trim(action)) > 0),
    entity_type TEXT NOT NULL CHECK (char_length(trim(entity_type)) > 0),
    entity_id UUID,
    summary TEXT NOT NULL CHECK (char_length(trim(summary)) > 0),
    old_values JSONB,
    new_values JSONB,
    ip_address TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_activity_logs_created_at ON public.activity_logs (created_at DESC);
CREATE INDEX idx_activity_logs_actor ON public.activity_logs (actor_user_id);
CREATE INDEX idx_activity_logs_entity ON public.activity_logs (entity_type, entity_id);

-- ----------------------------------------------------------------------------
-- 18. public_tracking_feed (Denormalized public projection for Realtime)
-- ----------------------------------------------------------------------------
CREATE TABLE public.public_tracking_feed (
    trip_id UUID PRIMARY KEY REFERENCES public.trips(id) ON DELETE CASCADE,
    trip_code TEXT NOT NULL,
    operating_date DATE NOT NULL,
    bus_number TEXT NOT NULL,
    bus_type TEXT NOT NULL CHECK (bus_type IN ('ac', 'non_ac')),
    route_code TEXT NOT NULL,
    route_name TEXT NOT NULL,
    direction TEXT NOT NULL,
    scheduled_departure TIMESTAMPTZ NOT NULL,
    expected_arrival TIMESTAMPTZ,
    trip_status TEXT NOT NULL CHECK (
        trip_status IN (
            'scheduled',
            'departed',
            'in_transit',
            'arrived',
            'completed',
            'delayed',
            'cancelled'
        )
    ),
    latest_terminal_name TEXT,
    latest_sequence_order SMALLINT,
    latest_event_type TEXT CHECK (
        latest_event_type IS NULL OR latest_event_type IN ('arrival', 'departure')
    ),
    latest_event_time TIMESTAMPTZ,
    latest_recorded_at TIMESTAMPTZ,
    is_delayed_submission BOOLEAN NOT NULL DEFAULT false,
    eta_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_public_feed_date_status ON public.public_tracking_feed (operating_date, trip_status);
CREATE INDEX idx_public_feed_bus_number ON public.public_tracking_feed (bus_number);

CREATE TRIGGER trg_public_tracking_feed_updated_at
BEFORE UPDATE ON public.public_tracking_feed
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
