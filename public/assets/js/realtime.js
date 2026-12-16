/**
 * Supabase Realtime Subscription Wrapper
 * Subscribes strictly to public.public_tracking_feed using ONLY the publishable key
 * retrieved from GET /api/v1/public/config.
 */

import { apiRequest } from './api.js';

let supabaseClient = null;
let activeChannel = null;

/**
 * Updates the UI Realtime connection status pill if present.
 */
function updatePill(pillId, state, label) {
    const pill = document.getElementById(pillId);
    if (!pill) return;
    pill.classList.remove('connected', 'reconnecting', 'error');
    if (state) pill.classList.add(state);
    const textNode = pill.querySelector('[data-realtime-label]');
    if (textNode) textNode.textContent = label;
    pill.title = {
        connected: 'Connected: updates appear the moment a timekeeper logs a checkpoint.',
        reconnecting: 'Re-establishing the live connection.',
        error: 'Live push is unavailable; the page refreshes automatically every few minutes.',
    }[state] || '';
}

/**
 * Initializes Supabase Realtime subscription on public.public_tracking_feed.
 *
 * @param {Object} options
 * @param {(payload: {eventType: string, new: Object, old: Object}) => void} options.onChange
 * @param {string} [options.pillId='realtime-status-pill']
 */
export async function subscribeToPublicTrackingFeed({ onChange, pillId = 'realtime-status-pill' }) {
    updatePill(pillId, 'reconnecting', 'Connecting…');

    try {
        const cfgRes = await apiRequest('/public/config', { method: 'GET' });
        const cfg = cfgRes?.data;

        if (!cfg?.supabase_url || !cfg?.supabase_publishable_key) {
            updatePill(pillId, 'error', 'Auto-refresh');
            return null;
        }

        if (typeof window.supabase?.createClient !== 'function') {
            updatePill(pillId, 'error', 'Auto-refresh');
            return null;
        }

        if (!supabaseClient) {
            supabaseClient = window.supabase.createClient(
                cfg.supabase_url,
                cfg.supabase_publishable_key,
                {
                    auth: {
                        persistSession: false,
                        autoRefreshToken: false,
                    },
                }
            );
        }

        if (activeChannel) {
            await supabaseClient.removeChannel(activeChannel);
            activeChannel = null;
        }

        activeChannel = supabaseClient
            .channel('public-tracking-feed-live')
            .on(
                'postgres_changes',
                {
                    event: '*',
                    schema: cfg.realtime_schema || 'public',
                    table: cfg.realtime_table || 'public_tracking_feed',
                },
                (payload) => {
                    if (typeof onChange === 'function') {
                        onChange(payload);
                    }
                }
            )
            .subscribe((status) => {
                if (status === 'SUBSCRIBED') {
                    updatePill(pillId, 'connected', 'Live');
                } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                    updatePill(pillId, 'error', 'Reconnecting…');
                } else if (status === 'CLOSED') {
                    updatePill(pillId, 'reconnecting', 'Reconnecting…');
                }
            });

        return activeChannel;
    } catch (err) {
        console.warn('Supabase Realtime initialization failed:', err);
        updatePill(pillId, 'error', 'Auto-refresh');
        return null;
    }
}
