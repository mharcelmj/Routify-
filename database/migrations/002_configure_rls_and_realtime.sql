-- ============================================================================
-- Migration 002: Configure Row Level Security & Supabase Realtime
-- Davao-Mati Bus Tracking and Dispatch Management System
-- Matches live Supabase migration: 20261213065233_configure_rls_and_realtime
-- ============================================================================

-- Enable RLS on all 18 public tables (default deny for anon/authenticated)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.terminals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.timekeeper_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.buses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.route_terminals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.route_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trip_personnel ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tracking_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tracking_correction_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tracking_update_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delay_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_tracking_feed ENABLE ROW LEVEL SECURITY;

-- Grant read-only access strictly on public_tracking_feed for public Realtime clients
GRANT SELECT ON public.public_tracking_feed TO anon, authenticated;

CREATE POLICY "Public read-only tracking feed"
    ON public.public_tracking_feed
    FOR SELECT
    TO anon, authenticated
    USING (true);

-- Publish ONLY public_tracking_feed to Supabase Realtime
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'public_tracking_feed'
    ) THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.public_tracking_feed;
    END IF;
END
$$;
