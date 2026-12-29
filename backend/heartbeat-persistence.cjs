'use strict';

function createHeartbeatPersistence({
    supabaseUrl,
    serviceKey,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    intervalMs = 60000
}) {
    const writes = new Map();
    const configured = Boolean(supabaseUrl && serviceKey);
    const validId = id =>
        typeof id === 'string' && /^HP-[0-9]{3,6}$/.test(id);

    const headers = {
        Authorization: `Bearer ${serviceKey}`,
        apikey: serviceKey,
        'Content-Type': 'application/json'
    };

    const endpoint = configured
        ? `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/devices`
        : '';

    async function record(deviceId, timestamp, trusted) {
        if (!configured || trusted !== true || !validId(deviceId)) {
            return false;
        }

        const currentTime = now();

        if (!Number.isSafeInteger(timestamp) ||
            timestamp <= 0 || timestamp > currentTime) {
            return false;
        }

        const previous = writes.get(deviceId);

        if (previous && (
            previous.pending ||
            currentTime - previous.attempt < intervalMs
        )) {
            return false;
        }

        if (!previous && writes.size >= 10000) {
            return false;
        }

        const entry = {
            pending: true,
            attempt: currentTime
        };

        writes.set(deviceId, entry);

        try {
            const iso = new Date(timestamp).toISOString();
            const query = new URLSearchParams({
                device_id: `eq.${deviceId}`,
                or: `(verified_last_seen.is.null,verified_last_seen.lt.${iso})`
            });

            const response = await fetchImpl(
                `${endpoint}?${query}`,
                {
                    method: 'PATCH',
                    headers: {
                        ...headers,
                        Prefer: 'return=minimal'
                    },
                    body: JSON.stringify({
                        verified_last_seen: iso
                    }),
                    signal: AbortSignal.timeout(5000)
                }
            );

            return response.ok === true;
        } catch {
            return false;
        } finally {
            entry.pending = false;
        }
    }

    async function read(deviceId) {
        if (!configured || !validId(deviceId)) {
            return null;
        }

        try {
            const query = new URLSearchParams({
                device_id: `eq.${deviceId}`,
                select: 'verified_last_seen',
                limit: '2'
            });

            const response = await fetchImpl(
                `${endpoint}?${query}`,
                {
                    method: 'GET',
                    headers,
                    signal: AbortSignal.timeout(5000)
                }
            );

            if (!response.ok) return null;

            const rows = await response.json();

            if (!Array.isArray(rows) || rows.length !== 1) {
                return null;
            }

            const value = rows[0].verified_last_seen;

            if (typeof value !== 'string') return null;

            const timestamp = Date.parse(value);

            return Number.isFinite(timestamp) &&
                timestamp > 0 && timestamp <= now()
                ? timestamp : null;
        } catch {
            return null;
        }
    }

    return {record, read};
}

module.exports = {createHeartbeatPersistence};