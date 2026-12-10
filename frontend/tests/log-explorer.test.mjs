import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFilterToken,
  extractXmlDataFields,
  extractAttributes,
  buildFallbackResult,
} from '../src/log-explorer-helpers.mjs';

test('appendFilterToken builds Datadog-style include/exclude tokens without duplicates', () => {
  assert.equal(appendFilterToken('', 'id', 41, false), 'id:41');
  assert.equal(appendFilterToken('id:41', 'provider', 'Kernel-Power', true), 'id:41 -provider:Kernel-Power');
  assert.equal(appendFilterToken('id:41', 'id', 41, false), 'id:41');
  assert.equal(appendFilterToken('', 'source', 'Windows Update', false), 'source:"Windows Update"');
});

test('extractXmlDataFields and extractAttributes surface Windows EventData and GPU fields', () => {
  const xml = "<Event><EventData><Data Name='BugcheckCode'>0</Data><Data Name='SleepInProgress'>0</Data><Data Name='Empty'></Data></EventData></Event>";
  const xmlFields = extractXmlDataFields(xml);
  assert.deepEqual(xmlFields, [
    { key: 'BugcheckCode', value: '0', fromXml: true },
    { key: 'SleepInProgress', value: '0', fromXml: true },
  ]);

  const attrs = extractAttributes({
    stream: 'events',
    level: 'error',
    source: 'Microsoft-Windows-Kernel-Power',
    channel: 'System',
    eventId: 41,
    raw: { recordId: 99, xml },
  });
  assert.ok(attrs.some(a => a.key === 'eventId' && a.value === '41' && a.filterField === 'id'));
  assert.ok(attrs.some(a => a.key === 'BugcheckCode' && a.value === '0' && a.fromXml));
});

test('buildFallbackResult filters, excludes PowerShell, computes facets and 60-bucket histogram', () => {
  const start = '2026-12-10T04:00:00.000Z';
  const end = '2026-12-10T06:00:00.000Z';
  const E = {
    events: [
      { time: '2026-12-10T04:10:00.000Z', channel: 'System', recordId: 1, provider: 'Microsoft-Windows-Kernel-Power', id: 41, level: 1, count: 1 },
      { time: '2026-12-10T04:15:00.000Z', channel: 'PS', recordId: 2, provider: 'Microsoft-Windows-PowerShell', id: 4103, level: 4, count: 1 },
      { time: '2026-12-10T05:00:00.000Z', channel: 'System', recordId: 3, provider: 'Microsoft-Windows-WHEA-Logger', id: 19, level: 3, count: 1 },
    ],
    cpu: [
      { time: '2026-12-10T04:10:01.000Z', temp: 72.5, load: 24.0, power: 40.1 },
    ],
    gpu: [],
  };

  const res = buildFallbackResult(E, {
    start,
    end,
    streams: ['events', 'cpu'],
    levels: [],
    search: '',
    includeProviders: [],
    excludeProviders: [],
    excludePowershell: true,
    sort: 'desc',
    offset: 0,
    limit: 200,
  });

  assert.equal(res.totalMatched, 3);
  assert.equal(res.entries[0].eventId, 19);
  assert.equal(res.facets.levels.error, 1);
  assert.equal(res.facets.levels.warn, 1);
  assert.equal(res.facets.levels.telemetry, 1);
  assert.equal(res.histogram.length, 60);
  assert.equal(res.histogram.reduce((s, b) => s + b.total, 0), 3);
});
