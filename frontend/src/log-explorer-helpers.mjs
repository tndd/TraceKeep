export const STREAM_CATALOG = [
  { key: 'events', label: 'Windowsイベント', category: 'system', defaultEnabled: true },
  { key: 'coordinator', label: 'コーディネーター', category: 'system', defaultEnabled: true },
  { key: 'evidence', label: 'イベント収集', category: 'system', defaultEnabled: true },
  { key: 'extended', label: 'カバレッジ集計', category: 'system', defaultEnabled: true },
  { key: 'maintenance', label: '圧縮・保全', category: 'system', defaultEnabled: true },
  { key: 'storage', label: 'ストレージ・NVMe', category: 'system', defaultEnabled: true },
  { key: 'reliability', label: '信頼性履歴', category: 'system', defaultEnabled: true },
  { key: 'power', label: '電源・ACPI', category: 'system', defaultEnabled: true },
  { key: 'configurationJournal', label: '構成変更履歴', category: 'system', defaultEnabled: true },
  { key: 'crashConfiguration', label: 'ダンプ構成', category: 'system', defaultEnabled: true },
  { key: 'diskSpace', label: '空き容量', category: 'system', defaultEnabled: true },
  { key: 'dumpArchive', label: 'ダンプ保管', category: 'system', defaultEnabled: true },
  { key: 'werArchive', label: 'WER保管', category: 'system', defaultEnabled: true },
  { key: 'sessions', label: 'セッション', category: 'system', defaultEnabled: true },
  { key: 'errors', label: '収集エラー', category: 'system', defaultEnabled: true },
  { key: 'cpu', label: 'CPUセンサー', category: 'telemetry', defaultEnabled: false },
  { key: 'board', label: '基板センサー', category: 'telemetry', defaultEnabled: false },
  { key: 'activity', label: 'GPU・負荷', category: 'telemetry', defaultEnabled: false },
  { key: 'performance', label: '性能カウンター', category: 'telemetry', defaultEnabled: false },
  { key: 'processes', label: 'プロセス', category: 'telemetry', defaultEnabled: false },
  { key: 'gpuDetails', label: 'GPU詳細', category: 'telemetry', defaultEnabled: false },
  { key: 'inventory', label: '機器・ドライバー', category: 'telemetry', defaultEnabled: false },
];

export const DEFAULT_SYSTEM_STREAMS = STREAM_CATALOG.filter(s => s.defaultEnabled).map(s => s.key);
export const ALL_STREAMS = STREAM_CATALOG.map(s => s.key);
export const STREAM_LABELS = Object.fromEntries(STREAM_CATALOG.map(s => [s.key, s.label]));

export const LEVEL_META = {
  error: { label: 'Error', color: '#ff8895' },
  warn: { label: 'Warn', color: '#efb968' },
  info: { label: 'Info', color: '#69b5dc' },
  telemetry: { label: 'Telemetry', color: '#50ded2' },
};

export function shortSource(source) {
  if (!source) return '—';
  return String(source).replace(/^Microsoft-Windows-/i, '');
}

export function formatTimeMs(isoOrMs) {
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function formatFullTimestamp(isoOrMs) {
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return String(isoOrMs || '—');
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${day} ${formatTimeMs(d.getTime())}`;
}

export function appendFilterToken(search, field, value, negate = false) {
  const rawVal = String(value ?? '').trim();
  if (!rawVal) return search || '';
  const quoted = /\s/.test(rawVal) ? `"${rawVal.replaceAll('"', '')}"` : rawVal;
  const token = `${negate ? '-' : ''}${field}:${quoted}`;
  const current = (search || '').trim();
  if (!current) return token;
  if (current.toLowerCase().includes(token.toLowerCase())) return current;
  return `${current} ${token}`;
}

export function extractXmlDataFields(xml) {
  if (!xml || typeof xml !== 'string') return [];
  const fields = [];
  const re = /<Data(?:\s+Name=['"]([^'"]+)['"])?[^>]*>([^<]+)<\/Data>/g;
  let match;
  while ((match = re.exec(xml)) !== null) {
    const val = match[2].trim();
    if (!val) continue;
    fields.push({ key: match[1] || 'Data', value: val, fromXml: true });
    if (fields.length >= 24) break;
  }
  return fields;
}

export function extractAttributes(entry) {
  if (!entry) return [];
  const attrs = [];
  const push = (key, value, filterField = key) => {
    if (value === null || value === undefined || value === '') return;
    attrs.push({ key, value: String(value), filterField });
  };
  push('stream', entry.stream, 'stream');
  push('level', entry.level, 'level');
  push('source', entry.source, 'provider');
  if (entry.channel) push('channel', entry.channel, 'channel');
  if (entry.eventId !== null && entry.eventId !== undefined) push('eventId', entry.eventId, 'id');

  const raw = entry.raw || {};
  for (const k of ['event', 'worker', 'backend', 'status', 'phase', 'pid', 'recordId', 'durationMs', 'sampleDurationMs', 'sequence', 'runId']) {
    if (raw[k] !== null && raw[k] !== undefined && raw[k] !== '') {
      push(k, raw[k], k);
    }
  }
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    push('errors', `${raw.errors.length}件`, null);
  }
  if (entry.stream === 'activity' && Array.isArray(raw.gpu) && raw.gpu[0]) {
    const g = raw.gpu[0];
    push('gpuTemp', g.temperatureC != null ? `${g.temperatureC} °C` : null, null);
    push('gpuPower', g.powerW != null ? `${g.powerW} W` : null, null);
    push('instantPower', g.instantPowerW != null ? `${g.instantPowerW} W` : null, null);
    if (g.pcieLinkGen != null || g.pcieLinkWidth != null) {
      push('pcieLink', `Gen${g.pcieLinkGen ?? '—'} x${g.pcieLinkWidth ?? '—'}`, null);
    }
    if (g.pstate) push('pstate', g.pstate, null);
    if (g.hwSlowdown) push('hwSlowdown', g.hwSlowdown, null);
  }
  if (typeof raw.xml === 'string') {
    for (const f of extractXmlDataFields(raw.xml)) {
      attrs.push({ key: f.key, value: f.value, filterField: null, fromXml: true });
    }
  }
  return attrs;
}

export function buildFallbackResult(E, query) {
  const startMs = Date.parse(query.start);
  const endMs = Date.parse(query.end);
  const selectedStreams = new Set(query.streams?.length ? query.streams : DEFAULT_SYSTEM_STREAMS);
  const levelFilter = new Set((query.levels || []).map(l => l.toLowerCase()));
  const includeProv = new Set((query.includeProviders || []).map(p => p.toLowerCase()));
  const excludeProv = new Set((query.excludeProviders || []).map(p => p.toLowerCase()));
  const needle = (query.search || '').trim().toLowerCase();

  const all = [];
  if (selectedStreams.has('events')) {
    for (const ev of E.events || []) {
      const ts = Date.parse(ev.time);
      if (!Number.isFinite(ts) || ts < startMs || ts >= endMs) continue;
      if (query.excludePowershell && String(ev.provider || '').includes('PowerShell')) continue;
      const lvl = ev.level === 1 || ev.level === 2 ? 'error' : ev.level === 3 ? 'warn' : 'info';
      all.push({
        id: `events:preview:${ev.channel}:${ev.recordId}:${ev.time}`,
        time: ev.time,
        ts,
        stream: 'events',
        level: lvl,
        source: ev.provider || 'Unknown',
        channel: ev.channel || '',
        eventId: ev.id ?? null,
        message: `${ev.channel || 'Event'} · ID ${ev.id ?? '—'}${ev.count > 1 ? ` · ${ev.count}件` : ''}`,
        file: 'preview-model',
        line: ev.recordId || 0,
        compressed: false,
        raw: ev,
      });
    }
  }
  if (selectedStreams.has('cpu')) {
    for (const r of E.cpu || []) {
      const ts = Date.parse(r.time);
      if (!Number.isFinite(ts) || ts < startMs || ts >= endMs) continue;
      all.push({
        id: `cpu:preview:${ts}`,
        time: r.time,
        ts,
        stream: 'cpu',
        level: 'telemetry',
        source: 'cpu',
        channel: '',
        eventId: null,
        message: `Tctl ${r.temp?.toFixed?.(1) ?? '—'}°C · Load ${r.load?.toFixed?.(1) ?? '—'}% · Pkg ${r.power?.toFixed?.(1) ?? '—'}W`,
        file: 'preview-model',
        line: 0,
        compressed: false,
        raw: r,
      });
    }
  }
  if (selectedStreams.has('activity')) {
    for (const r of E.gpu || []) {
      const ts = Date.parse(r.time);
      if (!Number.isFinite(ts) || ts < startMs || ts >= endMs) continue;
      all.push({
        id: `activity:preview:${ts}`,
        time: r.time,
        ts,
        stream: 'activity',
        level: 'telemetry',
        source: 'activity',
        channel: '',
        eventId: null,
        message: `GPU ${r.temp ?? '—'}°C · ${r.power ?? '—'}W · Gen${r.pcieGen ?? '—'} x${r.pcieWidth ?? '—'}`,
        file: 'preview-model',
        line: 0,
        compressed: false,
        raw: r,
      });
    }
  }

  const searched = needle
    ? all.filter(e =>
        e.message.toLowerCase().includes(needle) ||
        e.source.toLowerCase().includes(needle) ||
        e.stream.toLowerCase().includes(needle) ||
        String(e.eventId ?? '').includes(needle) ||
        JSON.stringify(e.raw).toLowerCase().includes(needle)
      )
    : all;

  const levelCounts = { error: 0, warn: 0, info: 0, telemetry: 0 };
  const provMap = new Map();
  const streamCounts = new Map();
  const buckets = Array.from({ length: 60 }, (_, i) => {
    const step = Math.max(1, endMs - startMs) / 60;
    return {
      start: Math.round(startMs + i * step),
      end: Math.round(startMs + (i + 1) * step),
      error: 0,
      warn: 0,
      info: 0,
      telemetry: 0,
      total: 0,
    };
  });

  const matched = [];
  for (const e of searched) {
    const sl = e.source.toLowerCase();
    const provOk = (includeProv.size === 0 || includeProv.has(sl)) && !excludeProv.has(sl);
    const lvlOk = levelFilter.size === 0 || levelFilter.has(e.level);
    if (provOk) levelCounts[e.level] = (levelCounts[e.level] || 0) + 1;
    if (lvlOk) provMap.set(e.source, (provMap.get(e.source) || 0) + 1);
    if (!provOk || !lvlOk) continue;
    matched.push(e);
    streamCounts.set(e.stream, (streamCounts.get(e.stream) || 0) + 1);
    const idx = Math.min(59, Math.max(0, Math.floor(((e.ts - startMs) / Math.max(1, endMs - startMs)) * 60)));
    buckets[idx][e.level]++;
    buckets[idx].total++;
  }

  matched.sort((a, b) => (query.sort === 'asc' ? a.ts - b.ts : b.ts - a.ts));
  const offset = query.offset || 0;
  const limit = query.limit || 200;
  const page = matched.slice(offset, offset + limit);

  return {
    schemaVersion: 1,
    start: query.start,
    end: query.end,
    startMs,
    endMs,
    durationMs: 1,
    totalMatched: matched.length,
    offset,
    limit,
    hasMore: offset + page.length < matched.length,
    powershellHidden: 0,
    invalidLines: 0,
    issues: [],
    entries: page,
    histogram: buckets,
    facets: {
      streams: STREAM_CATALOG.map(s => ({ ...s, count: selectedStreams.has(s.key) ? (streamCounts.get(s.key) || 0) : null })),
      levels: levelCounts,
      providers: [...provMap.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30)
        .map(([name, count]) => ({ name, count })),
    },
  };
}
