import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

import { mailRejectCode, recordUsage, resetUsageLogForTests, statusClass, type UsageDataset } from './usage.ts';

function fake() {
  const points: Array<{ indexes?: string[]; blobs?: string[]; doubles?: number[] }> = [];
  const dataset: UsageDataset = { writeDataPoint: (p) => { points.push(p); } };
  return { points, dataset };
}

describe('recordUsage', () => {
  it('writes only fixed words and three numbers', () => {
    const { points, dataset } = fake();
    recordUsage({ USAGE: dataset }, { name: '/mail/[id]', outcome: 'ok', status: 200, ms: 12.5, bytes: 0, count: 0 });
    assert.deepEqual(points, [{ indexes: ['/mail/[id]'], blobs: ['/mail/[id]', 'ok', '2xx'], doubles: [12.5, 0, 0] }]);
  });

  it('does nothing without a binding', () => {
    assert.doesNotThrow(() => recordUsage(undefined, { name: 'x', outcome: 'ok', status: 200 }));
    assert.doesNotThrow(() => recordUsage({}, { name: 'x', outcome: 'ok', status: 200 }));
  });

  it('never throws when the dataset throws', () => {
    const dataset: UsageDataset = { writeDataPoint: () => { throw new Error('boom'); } };
    assert.doesNotThrow(() => recordUsage({ USAGE: dataset }, { name: 'x', outcome: 'ok', status: 200 }));
  });

  it('says once that the binding is missing, never per request, with fixed words only', (t) => {
    resetUsageLogForTests();
    const warn = t.mock.method(console, 'warn', () => {});
    for (let i = 0; i < 5; i++) recordUsage({ NOT_USAGE: 1 }, { name: 'bob@example.test', outcome: 'ok', status: 200 });
    recordUsage(undefined, { name: 'x', outcome: 'ok', status: 200 });
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(warn.mock.calls[0].arguments.length, 1);
    assert.equal(warn.mock.calls[0].arguments[0], 'stanchion usage: USAGE binding is missing, so no usage events are recorded');
  });

  it('logs a failed write at most once a minute, with the error type only', (t) => {
    resetUsageLogForTests();
    const error = t.mock.method(console, 'error', () => {});
    const dataset: UsageDataset = { writeDataPoint: () => { throw new TypeError('secret@example.test says hi'); } };
    for (let i = 0; i < 5; i++) recordUsage({ USAGE: dataset }, { name: 'x', outcome: 'ok', status: 200 });
    assert.equal(error.mock.callCount(), 1);
    const line = String(error.mock.calls[0].arguments[0]);
    assert.equal(line, 'stanchion usage: a usage write failed (TypeError)');
    assert.equal(error.mock.calls[0].arguments.length, 1);
    assert.ok(!line.includes('example.test'));
  });

  it('does not log when a write works', (t) => {
    resetUsageLogForTests();
    const warn = t.mock.method(console, 'warn', () => {});
    const error = t.mock.method(console, 'error', () => {});
    const { dataset } = fake();
    recordUsage({ USAGE: dataset }, { name: 'x', outcome: 'ok', status: 200 });
    assert.equal(warn.mock.callCount() + error.mock.callCount(), 0);
  });

  it('replaces a free-text or over-long name with other', () => {
    const { points, dataset } = fake();
    recordUsage({ USAGE: dataset }, { name: 'a'.repeat(300), outcome: '', status: NaN });
    recordUsage({ USAGE: dataset }, { name: 'bob@example.test says hi', outcome: 'ok', status: 200 });
    assert.equal(points[1].blobs?.[0], 'other');
    assert.equal(points[0].blobs?.[0], 'other');
    assert.deepEqual(points[0].blobs?.slice(1), ['ok', '0xx']);
    assert.deepEqual(points[0].doubles, [0, 0, 0]);
  });
});

describe('statusClass', () => {
  it('reduces a status to its class', () => {
    assert.equal(statusClass(204), '2xx');
    assert.equal(statusClass(503), '5xx');
    assert.equal(statusClass(0), '0xx');
  });
});

describe('mailRejectCode', () => {
  it('maps our fixed reject texts to fixed codes', () => {
    assert.equal(mailRejectCode('Message exceeds the configured size limit'), 'size_limit');
    assert.equal(mailRejectCode('Stanchion: recipient unavailable; verify the address or contact the organisation'), 'unknown_recipient');
    assert.equal(mailRejectCode('Attachment type not allowed'), 'attachment_type');
  });

  it('journal refusals have their own code', () => {
    assert.equal(mailRejectCode('Stanchion: journal report refused'), 'journal_refused');
  });

  it('does not match by prefix except for the recipient text', () => {
    assert.equal(mailRejectCode('Attachment type not allowed: bob@example.test'), 'rejected_other');
  });

  it('turns anything unknown into rejected_other and never echoes it', () => {
    assert.equal(mailRejectCode('550 bob@example.test mailbox full'), 'rejected_other');
    assert.equal(mailRejectCode(undefined), 'rejected_other');
  });
});

describe('reject codes stay in step with the email worker', () => {
  it('every fixed reject text in the worker maps to its own code, never rejected_other', () => {
    const source = readFileSync(new URL('../../../apps/email-worker/src/index.ts', import.meta.url), 'utf8');
    const literals = [...source.matchAll(/setReject\('([^']+)'\)/g)].map((m) => m[1]);
    assert.ok(literals.length >= 9, 'expected the fixed reject texts to be found');
    for (const text of literals) assert.notEqual(mailRejectCode(text), 'rejected_other', text);
  });
});
