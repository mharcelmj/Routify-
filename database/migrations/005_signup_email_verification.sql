-- ============================================================================
-- Migration 005: Unverified sign-up emails
-- `email_unverified` is true when an account was self-registered with a password
-- and nobody has proven they own its email address. The first Google sign-in with
-- that address proves it: the flag is cleared and the sign-up password is discarded.
-- The app applies 004 and 005 itself on first use (UserRepository::ensureSchema).
-- Safe to run more than once.
-- ============================================================================

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_attribute
        WHERE attrelid = 'public.users'::regclass
          AND attname = 'email_unverified'
          AND NOT attisdropped
    ) THEN
        ALTER TABLE public.users
            ADD COLUMN email_unverified BOOLEAN NOT NULL DEFAULT false;

        -- Accounts that already signed up with a password and never used Google,
        -- unless an admin has since given them a new password.
        UPDATE public.users u
        SET email_unverified = true
        WHERE EXISTS (
                SELECT 1 FROM public.activity_logs l
                WHERE l.entity_id = u.id AND l.action = 'auth.timekeeper_registered'
            )
          AND NOT EXISTS (
                SELECT 1 FROM public.activity_logs l
                WHERE l.entity_id = u.id
                  AND l.action IN ('auth.google_login', 'timekeeper.password_reset')
            );
    END IF;
END
$$;
