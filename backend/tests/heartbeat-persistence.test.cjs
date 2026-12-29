'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createHeartbeatPersistence} =
    require('../heartbeat-persistence.cjs');

function setup(options = {}) {
    let clock = 1798569000000;
    const calls = [];
    const rows = new Map();

    const service = createHeartbeatPersistence({
        supabaseUrl: 'https://example.invalid',
        serviceKey: options.disabled ? '' : 'test-key',
        now: () => clock,
        fetchImpl: async (url, request) => {
            calls.push({url, request});

            if (options.outage) {
                throw new Error('Database unavailable');
            }

            const query = new URL(url).searchParams;
            const id = query.get('device_id').slice(3);

            if (request.method === 'PATCH') {
                const body = JSON.parse(request.body);
                const value = body.verified_last_seen;
                const previous = rows.get(id);

                assert.equal(
                    query.get('or'),
                    `(verified_last_seen.is.null,verified_last_seen.lt.${value})`
                );

                if (!previous ||
                    Date.parse(value) > Date.parse(previous)) {
                    rows.set(id, value);
                }

                return {ok: true};
            }

            return {
                ok: true,
                json: async () => [{
                    verified_last_seen: rows.get(id) || null
                }]
            };
        }
    });

    return {
        service,
        calls,
        rows,
        now: () => clock,
        advance: ms => {clock += ms;}
    };
}

test('Verified telemetry persists heartbeat', async () => {
    const s = setup();
    assert.equal(
        await s.service.record('HP-002', s.now(), true),
        true
    );
    assert.equal(s.calls.length, 1);
    assert.equal(
        await s.service.read('HP-002'),
        s.now()
    );
});

test('Unverified telemetry cannot persist', async () => {
    const s = setup();
    assert.equal(
        await s.service.record('HP-002', s.now(), false),
        false
    );
    assert.equal(s.calls.length, 0);
});

test('Controller heartbeat records remain independent', async () => {
    const s = setup();
    await s.service.record('HP-002', s.now(), true);
    s.advance(1000);
    await s.service.record('HP-003', s.now(), true);
    assert.equal(await s.service.read('HP-002'), s.now() - 1000);
    assert.equal(await s.service.read('HP-003'), s.now());
});

test('Database writes are limited to once per minute', async () => {
    const s = setup();
    await s.service.record('HP-002', s.now(), true);
    s.advance(30000);
    assert.equal(
        await s.service.record('HP-002', s.now(), true),
        false
    );
    s.advance(30000);
    assert.equal(
        await s.service.record('HP-002', s.now(), true),
        true
    );
    assert.equal(s.calls.length, 2);
});

test('Older heartbeat cannot overwrite newer heartbeat', async () => {
    const s = setup();
    const original = s.now();
    await s.service.record('HP-002', original, true);
    s.advance(60000);
    await s.service.record('HP-002', original - 1000, true);
    assert.equal(await s.service.read('HP-002'), original);
});

test('Future timestamps are rejected', async () => {
    const s = setup();
    assert.equal(
        await s.service.record('HP-002', s.now() + 1000, true),
        false
    );
    assert.equal(s.calls.length, 0);
});

test('Invalid timestamps are rejected', async () => {
    const s = setup();

    for (const value of [null, 0, -1, NaN, Infinity, '123']) {
        assert.equal(
            await s.service.record('HP-002', value, true),
            false
        );
    }

    assert.equal(s.calls.length, 0);
});

test('Invalid controller identity is rejected', async () => {
    const s = setup();
    assert.equal(
        await s.service.record('INVALID', s.now(), true),
        false
    );
    assert.equal(s.calls.length, 0);
});

test('Missing database configuration is safe', async () => {
    const s = setup({disabled: true});
    assert.equal(
        await s.service.record('HP-002', s.now(), true),
        false
    );
    assert.equal(await s.service.read('HP-002'), null);
    assert.equal(s.calls.length, 0);
});

test('Database outage is handled safely', async () => {
    const s = setup({outage: true});
    assert.equal(
        await s.service.record('HP-002', s.now(), true),
        false
    );
    assert.equal(await s.service.read('HP-002'), null);
});

test('Controller without history returns null', async () => {
    const s = setup();
    assert.equal(await s.service.read('HP-004'), null);
});

test('Future database heartbeat is not restored', async () => {
    const s = setup();
    s.rows.set(
        'HP-002',
        new Date(s.now() + 60000).toISOString()
    );
    assert.equal(await s.service.read('HP-002'), null);
});

test('Malformed database heartbeat is not restored', async () => {
    const s = setup();
    s.rows.set('HP-002', 'invalid-date');
    assert.equal(await s.service.read('HP-002'), null);
});

test('Persistence writes only the verified heartbeat field', async () => {
    const s = setup();
    await s.service.record('HP-002', s.now(), true);

    const body = JSON.parse(s.calls[0].request.body);

    assert.deepEqual(Object.keys(body), ['verified_last_seen']);
});