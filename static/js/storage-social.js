/**
 * Social Share: Postiz and Gemini through the server.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        authenticatedFetch, apiErrorMessage,
    } = parts;

    // Drafting fetches a page and waits on Gemini; gunicorn allows 90s.
    const SOCIAL_TIMEOUT_MS = 85000;

    Object.assign(parts.api, {
        // Social Share: live calls through the server to Postiz and Gemini; nothing
        // is cached, the drafts live in the page until scheduled.
        getSocialConfig: async function() {
            const res = await authenticatedFetch('/api/social/config');
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        saveSocialConfig: async function(config) {
            const res = await authenticatedFetch('/api/social/config', { method: 'POST', body: JSON.stringify(config) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        testSocialConnection: async function() {
            const res = await authenticatedFetch('/api/social/test', { method: 'POST', body: JSON.stringify({}) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        getSocialIntegrations: async function() {
            const res = await authenticatedFetch('/api/social/integrations', { signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        socialPreview: async function(url) {
            const res = await authenticatedFetch('/api/social/preview', {
                method: 'POST',
                body: JSON.stringify({ url }),
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        // Every open Postiz slot in [startIso, endIso) (the caller's local
        // midnights): { slots: [ISO-8601 UTC, ...] } ascending.
        socialSlots: async function(channelId, startIso, endIso) {
            const q = new URLSearchParams({ channel: channelId, start: startIso, end: endIso });
            const res = await authenticatedFetch(`/api/social/slots?${q}`, {
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        // Postiz posts in [startIso, endIso): { configured, posts, postiz_url }.
        socialPosts: async function(startIso, endIso) {
            const q = new URLSearchParams({ start: startIso, end: endIso });
            const res = await authenticatedFetch(`/api/social/posts?${q}`, {
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        socialDraft: async function(url, channels) {
            const res = await authenticatedFetch('/api/social/draft', {
                method: 'POST',
                body: JSON.stringify({ url, channels }),
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        // request.mode is 'now', 'schedule' (with date, or Postiz's next free
        // slot) or 'draft'; see social_plugin.schedule().
        socialSchedule: async function(request) {
            const res = await authenticatedFetch('/api/social/schedule', {
                method: 'POST',
                body: JSON.stringify(request),
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },
    });
})(this);
