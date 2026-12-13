-- ============================================================================
-- Seed 001: Official Davao-Mati Checkpoints, Directional Routes & Segments
-- Davao-Mati Bus Tracking and Dispatch Management System
-- Matches live Supabase migration: 20261213065245_seed_initial_routes
-- NOTE: estimated_duration_minutes is intentionally NULL (admin-configurable).
-- ============================================================================

INSERT INTO public.terminals (code, name, location, description, is_active)
VALUES
    ('MATI',       'Mati',       'Mati City, Davao Oriental',    'Initial supplied route checkpoint', true),
    ('MANIKLING',  'Manikling',  'San Isidro / Manikling',       'Initial supplied route checkpoint', true),
    ('LUPON',      'Lupon',      'Lupon, Davao Oriental',        'Initial supplied route checkpoint', true),
    ('BANAYBANAY', 'Banaybanay', 'Banaybanay, Davao Oriental',   'Initial supplied route checkpoint', true),
    ('PANTUKAN',   'Pantukan',   'Pantukan, Davao de Oro',       'Initial supplied route checkpoint', true),
    ('MABINI',     'Mabini',     'Mabini, Davao de Oro',         'Initial supplied route checkpoint', true),
    ('MACO',       'Maco',       'Maco, Davao de Oro',           'Initial supplied route checkpoint', true),
    ('TAGUM',      'Tagum',      'Tagum City, Davao del Norte',  'Initial supplied route checkpoint', true),
    ('CARMEN',     'Carmen',     'Carmen, Davao del Norte',      'Initial supplied route checkpoint', true),
    ('PANABO',     'Panabo',     'Panabo City, Davao del Norte', 'Initial supplied route checkpoint', true),
    ('DAVAO',      'Davao',      'Davao City',                   'Initial supplied route checkpoint', true)
ON CONFLICT DO NOTHING;

INSERT INTO public.routes (route_code, name, direction, origin_terminal_id, destination_terminal_id, is_active)
VALUES
    (
        'MATI-DAVAO',
        'Mati to Davao',
        'Mati City to Davao City',
        (SELECT id FROM public.terminals WHERE code = 'MATI'),
        (SELECT id FROM public.terminals WHERE code = 'DAVAO'),
        true
    ),
    (
        'DAVAO-MATI',
        'Davao to Mati',
        'Davao City to Mati City',
        (SELECT id FROM public.terminals WHERE code = 'DAVAO'),
        (SELECT id FROM public.terminals WHERE code = 'MATI'),
        true
    )
ON CONFLICT DO NOTHING;

WITH ordered_stops(seq, code) AS (
    VALUES
        (1,  'MATI'),
        (2,  'MANIKLING'),
        (3,  'LUPON'),
        (4,  'BANAYBANAY'),
        (5,  'PANTUKAN'),
        (6,  'MABINI'),
        (7,  'MACO'),
        (8,  'TAGUM'),
        (9,  'CARMEN'),
        (10, 'PANABO'),
        (11, 'DAVAO')
)
INSERT INTO public.route_terminals (route_id, terminal_id, sequence_order)
SELECT
    (SELECT id FROM public.routes WHERE route_code = 'MATI-DAVAO'),
    t.id,
    o.seq
FROM ordered_stops o
JOIN public.terminals t ON t.code = o.code
ON CONFLICT (route_id, sequence_order) DO NOTHING;

WITH ordered_stops(seq, code) AS (
    VALUES
        (1,  'DAVAO'),
        (2,  'PANABO'),
        (3,  'CARMEN'),
        (4,  'TAGUM'),
        (5,  'MACO'),
        (6,  'MABINI'),
        (7,  'PANTUKAN'),
        (8,  'BANAYBANAY'),
        (9,  'LUPON'),
        (10, 'MANIKLING'),
        (11, 'MATI')
)
INSERT INTO public.route_terminals (route_id, terminal_id, sequence_order)
SELECT
    (SELECT id FROM public.routes WHERE route_code = 'DAVAO-MATI'),
    t.id,
    o.seq
FROM ordered_stops o
JOIN public.terminals t ON t.code = o.code
ON CONFLICT (route_id, sequence_order) DO NOTHING;

INSERT INTO public.route_segments (
    route_id,
    from_terminal_id,
    to_terminal_id,
    segment_order,
    estimated_duration_minutes
)
SELECT
    rt_from.route_id,
    rt_from.terminal_id,
    rt_to.terminal_id,
    rt_from.sequence_order,
    NULL
FROM public.route_terminals rt_from
JOIN public.route_terminals rt_to
  ON rt_to.route_id = rt_from.route_id
 AND rt_to.sequence_order = rt_from.sequence_order + 1
ON CONFLICT (route_id, segment_order) DO NOTHING;
