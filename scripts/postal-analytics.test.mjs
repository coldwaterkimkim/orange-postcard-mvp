import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { screenEvent } from '../server/analytics.mjs';
import { safeResult } from '../server/analytics-queue.mjs';

test('delivery clicks cross the screen gate, carrier outcomes stay server-only', async () => {
    const fields = { distinct_id: randomUUID(), uuid: randomUUID() };
    const properties = { order_key: randomUUID() };
    const unsafe = { ...properties, trackingNumber: '1000000000001' };
    const clicked = await screenEvent({ ...fields, event: 'delivery_tracking_clicked', properties: unsafe });
    assert.deepEqual(clicked.properties, properties);
    for (const event of ['shipment_delivered','shipment_exception']) {
        const payload = { ...fields, event, properties };
        await assert.rejects(screenEvent(payload));
        const result = { ...payload, timestamp: new Date().toISOString() };
        assert.ok(safeResult(result));
        assert.ok(!safeResult({ ...result, properties: unsafe }));
    }
});
