-- ============================================================================
-- Migration 004: Timekeeper Self-Registration & Admin Approval Workflow
-- Allows prospective timekeepers to create an account (standard or Google)
-- in a locked `pending` state until an administrator approves them.
-- ============================================================================

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'approved'
        CHECK (approval_status IN ('pending', 'approved', 'rejected')),
    ADD COLUMN IF NOT EXISTS requested_terminal_id UUID
        REFERENCES public.terminals(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS reviewed_by UUID
        REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_pending_timekeepers
    ON public.users (created_at DESC)
    WHERE role = 'timekeeper' AND approval_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_users_requested_terminal
    ON public.users (requested_terminal_id)
    WHERE requested_terminal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.validate_timekeeper_assignment()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_role TEXT;
    v_active BOOLEAN;
    v_approval TEXT;
BEGIN
    SELECT role, is_active, approval_status INTO v_role, v_active, v_approval
    FROM public.users
    WHERE id = NEW.user_id;

    IF v_role IS NULL OR v_role <> 'timekeeper' THEN
        RAISE EXCEPTION 'Only users with role "timekeeper" can be assigned to a terminal.';
    END IF;

    IF NEW.is_active = true AND v_approval <> 'approved' THEN
        RAISE EXCEPTION 'Cannot assign a timekeeper account that has not been approved by an administrator.';
    END IF;

    IF NEW.is_active = true AND v_active = false THEN
        RAISE EXCEPTION 'Cannot assign an inactive timekeeper account to a terminal.';
    END IF;

    RETURN NEW;
END;
$$;
