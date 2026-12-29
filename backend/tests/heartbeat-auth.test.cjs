'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {createFactoryRegistry} = require('../factory-registry.cjs');

const key = 'A'.repeat(64);
const wrongKey = 'B'.repeat(64);
const deviceId = 'HP-002';
const hash = value =>
    crypto.createHash('sha256').update(value).digest('hex');

async function check(options = {}) {
    const registry = createFactoryRegistry({
        supabaseUrl: 'https://example.invalid',
        serviceKey: 'test-service',
        anonKey: 'test-anon',
        enabled: options.enabled !== false,
        legacyTelemetryIds: options.compatible ? [deviceId] : [],
        legacySecrets: options.legacySecret
            ? {[deviceId]: key} : {},
        fetchImpl: async () => {
            if (options.outage) throw new Error('Unavailable');
            return {
                ok: true,
                json: async () => options.record
                    ? [options.record] : []
            };
        }
    });

    const req = {
        method: 'POST',
        body: {
            deviceId,
            ...(options.conflict ? {device_id: 'HP-003'} : {})
        },
        headers: options.secret
            ? {'x-device-secret': options.secret} : {}
    };

    let admitted = false;
    let status = 200;

    const res = {
        status(value) {
            status = value;
            return this;
        },
        json() {
            return this;
        }
    };

    await registry.requireTelemetryAuth(
        req, res, () => { admitted = true; }
    );

    return {
        admitted,
        status,
        trusted: req.verifiedDeviceCredentials === true,
        deviceId: req.deviceId
    };
}

const record = {
    device_id: deviceId,
    secret_hash: hash(key),
    enabled: true
};

test('Enrolled valid credentials are trusted', async () => {
    const result = await check({record, secret: key});
    assert.equal(result.admitted, true);
    assert.equal(result.trusted, true);
    assert.equal(result.deviceId, deviceId);
});

test('Valid legacy secret is trusted', async () => {
    const result = await check({
        legacySecret: true, secret: key
    });
    assert.equal(result.admitted, true);
    assert.equal(result.trusted, true);
});

test('Compatibility without credentials is not trusted', async () => {
    const result = await check({compatible: true});
    assert.equal(result.admitted, true);
    assert.equal(result.trusted, false);
});

test('Compatibility with incorrect secret is not trusted', async () => {
    const result = await check({
        compatible: true,
        legacySecret: true,
        secret: wrongKey
    });
    assert.equal(result.admitted, true);
    assert.equal(result.trusted, false);
});

test('Incorrect enrolled credentials are rejected', async () => {
    const result = await check({record, secret: wrongKey});
    assert.equal(result.admitted, false);
    assert.equal(result.trusted, false);
    assert.equal(result.status, 401);
});

test('Revoked enrollment is not trusted', async () => {
    const result = await check({
        record: {...record, enabled: false},
        secret: key,
        compatible: true,
        legacySecret: true
    });
    assert.equal(result.admitted, false);
    assert.equal(result.trusted, false);
});

test('Disabled registry bypass is not trusted', async () => {
    const result = await check({enabled: false, secret: key});
    assert.equal(result.admitted, true);
    assert.equal(result.trusted, false);
});

test('Registry outage cannot establish trust', async () => {
    const result = await check({
        outage: true, compatible: true
    });
    assert.equal(result.admitted, false);
    assert.equal(result.trusted, false);
    assert.equal(result.status, 503);
});

test('Conflicting controller IDs are rejected', async () => {
    const result = await check({
        record, secret: key, conflict: true
    });
    assert.equal(result.admitted, false);
    assert.equal(result.trusted, false);
    assert.equal(result.status, 400);
});