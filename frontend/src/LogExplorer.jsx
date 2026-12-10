import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import {
  MagnifyingGlassIcon,
  XMarkIcon,
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ChevronRightIcon,
  ChevronDownIcon,
  FunnelIcon,
  ClockIcon,
  ClipboardDocumentIcon,
  CheckIcon,
  ArrowsUpDownIcon,
  PlusIcon,
  MinusIcon,
  ArrowUpRightIcon,
} from '@heroicons/react/24/outline';
import { useData } from './DataContext';
import { Chart } from './Charts';
import {
  ALL_STREAMS,
  DEFAULT_SYSTEM_STREAMS,
  LEVEL_META,
  STREAM_CATALOG,
  STREAM_LABELS,
  appendFilterToken,
  buildFallbackResult,
  extractAttributes,
  formatFullTimestamp,
  formatTimeMs,
  shortSource,
} from './log-explorer-helpers.mjs';

const PAGE_SIZE = 200;

function LogHistogram({ buckets, onZoom, collapsed, onToggle }) {
  const [hover, setHover] = useState(null);

  return (
    <div className={`log-hist-wrap ${collapsed ? 'collapsed' : ''}`}>
      <div className="log-hist-head">
        <button
          type="button"
          className="log-hist-toggle"
          onClick={onToggle}
          aria-expanded={!collapsed}
          title={collapsed ? '時系列分布グラフを展開' : '時系列分布グラフを折りたたむ'}
        >
          {collapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
          <span>時系列分布</span>
        </button>
        <span className="log-hist-readout">
          {hover ? (
            <>
              {formatTimeMs(hover.start).slice(0, 8)}–{formatTimeMs(hover.end).slice(0, 8)} ·{' '}
              <b>{hover.total.toLocaleString()}件</b>
              {hover.error > 0 && <em className="tone-error"> Error {hover.error}</em>}
              {hover.warn > 0 && <em className="tone-warn"> Warn {hover.warn}</em>}
              {hover.info > 0 && <em className="tone-info"> Info {hover.info}</em>}
              {hover.telemetry > 0 && <em className="tone-telemetry"> Tel {hover.telemetry}</em>}
            </>
          ) : (
            <span className="log-hist-legend">
              {['error', 'warn', 'info', 'telemetry'].map(k => (
                <span key={k}>
                  <i style={{ background: LEVEL_META[k].color }} />
                  {LEVEL_META[k].label}
                </span>
              ))}
              {!collapsed && <span className="log-hist-hint">ドラッグ／クリックでズーム</span>}
            </span>
          )}
        </span>
      </div>
      {!collapsed && (
        <Chart
          height={54}
          label="ログ件数の時系列ヒストグラム"
          draw={(s, w, h) => {
            if (!buckets?.length) return;
            const left = 34;
            const right = 8;
            const top = 4;
            const bottom = h - 17;
            const x = d3
              .scaleLinear()
              .domain([buckets[0].start, buckets[buckets.length - 1].end])
              .range([left, w - right]);
            const maxTotal = d3.max(buckets, b => b.total) || 1;
            const y = d3.scaleLinear().domain([0, maxTotal]).nice(2).range([bottom, top]);

            s.append('g')
              .attr('class', 'axis')
              .attr('transform', `translate(${left},0)`)
              .call(d3.axisLeft(y).ticks(2).tickSize(-(w - left - right)))
              .call(g => g.select('.domain').remove())
              .selectAll('.tick line')
              .attr('opacity', 0.14);

            const levels = ['error', 'warn', 'info', 'telemetry'];
            const barW = Math.max(2, (w - left - right) / buckets.length - 1.5);

            buckets.forEach((b, i) => {
              if (!b.total) return;
              const bx = left + (i * (w - left - right)) / buckets.length;
              let acc = 0;
              levels.forEach(lvl => {
                const v = b[lvl] || 0;
                if (!v) return;
                const y0 = y(acc);
                const y1 = y(acc + v);
                acc += v;
                s.append('rect')
                  .attr('x', bx)
                  .attr('y', y1)
                  .attr('width', barW)
                  .attr('height', Math.max(1.5, y0 - y1))
                  .attr('rx', 1)
                  .attr('fill', LEVEL_META[lvl].color)
                  .attr('opacity', 0.88);
              });
            });

            s.append('g')
              .attr('class', 'axis')
              .attr('transform', `translate(0,${bottom})`)
              .call(
                d3
                  .axisBottom(x)
                  .ticks(w < 680 ? 4 : 7)
                  .tickFormat(ms => formatTimeMs(ms).slice(0, 8))
              );

            const brush = d3
              .brushX()
              .extent([
                [left, top],
                [w - right, bottom],
              ])
              .on('end', ev => {
                if (!ev.sourceEvent) return;
                if (!ev.selection) return;
                const [x0, x1] = ev.selection;
                if (x1 - x0 < 4) return;
                const sMs = Math.round(x.invert(x0));
                const eMs = Math.round(x.invert(x1));
                if (eMs > sMs + 1000) onZoom?.(sMs, eMs);
              });

            const overlay = s.append('g').attr('class', 'log-brush').call(brush);
            overlay
              .select('.overlay')
              .on('pointermove', ev => {
                const [mx] = d3.pointer(ev);
                const idx = Math.floor(((mx - left) / Math.max(1, w - left - right)) * buckets.length);
                setHover(buckets[Math.max(0, Math.min(buckets.length - 1, idx))] || null);
              })
              .on('pointerleave', () => setHover(null))
              .on('click', ev => {
                const [mx] = d3.pointer(ev);
                const idx = Math.floor(((mx - left) / Math.max(1, w - left - right)) * buckets.length);
                const b = buckets[Math.max(0, Math.min(buckets.length - 1, idx))];
                if (b && b.end > b.start) onZoom?.(b.start, b.end);
              });
          }}
        />
      )}
    </div>
  );
}

function JsonNode({ name, value, depth = 0 }) {
  const isArr = Array.isArray(value);
  const isObj = value !== null && typeof value === 'object' && !isArr;
  const expandable = isArr || isObj;
  const itemCount = isArr ? value.length : isObj ? Object.keys(value).length : 0;
  const defaultOpen = depth === 0 || (depth === 1 && itemCount > 0 && itemCount <= 12);
  const [open, setOpen] = useState(defaultOpen);

  if (!expandable) {
    let cls = 'jt-val';
    let text = String(value);
    if (value === null) {
      cls += ' jt-null';
      text = 'null';
    } else if (typeof value === 'boolean') {
      cls += ' jt-bool';
    } else if (typeof value === 'number') {
      cls += ' jt-num';
    } else {
      cls += ' jt-str';
      text = `"${value}"`;
    }
    return (
      <div className="jt-leaf" style={{ paddingLeft: depth * 14 }}>
        {name !== undefined && (
          <>
            <span className="jt-key">{name}</span>
            <span className="jt-colon">: </span>
          </>
        )}
        <span className={cls}>{text}</span>
      </div>
    );
  }

  return (
    <div className="jt-branch">
      <button
        type="button"
        className="jt-toggle"
        style={{ paddingLeft: depth * 14 }}
        onClick={() => setOpen(o => !o)}
      >
        {open ? <ChevronDownIcon className="jt-caret" /> : <ChevronRightIcon className="jt-caret" />}
        {name !== undefined && (
          <>
            <span className="jt-key">{name}</span>
            <span className="jt-colon">: </span>
          </>
        )}
        <span className="jt-meta">
          {isArr ? `[${itemCount} items]` : `{${itemCount} keys}`}
        </span>
      </button>
      {open && (
        <div className="jt-children">
          {isArr
            ? value.slice(0, 120).map((item, idx) => (
                <JsonNode key={idx} name={String(idx)} value={item} depth={depth + 1} />
              ))
            : Object.entries(value).map(([k, v]) => (
                <JsonNode key={k} name={k} value={v} depth={depth + 1} />
              ))}
          {isArr && value.length > 120 && (
            <div className="jt-leaf jt-meta" style={{ paddingLeft: (depth + 1) * 14 }}>
              … 他 {value.length - 120} 件（生JSONタブで全件表示）
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function LogInspector({ entry, onClose, onFilterToken, onContext, onJumpPage }) {
  const [tab, setTab] = useState('tree');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
    if (tab === 'xml' && typeof entry?.raw?.xml !== 'string') setTab('tree');
  }, [entry?.id]);

  if (!entry) return null;
  const attrs = extractAttributes(entry);
  const hasXml = typeof entry.raw?.xml === 'string' && entry.raw.xml.length > 0;
  const lvl = LEVEL_META[entry.level] || LEVEL_META.info;

  const copyJson = async () => {
    try {
      await navigator.clipboard?.writeText(JSON.stringify(entry.raw, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  const targetPage =
    entry.stream === 'cpu'
      ? 'cpu'
      : entry.stream === 'activity' || entry.stream === 'gpuDetails'
      ? 'gpu'
      : entry.stream === 'board'
      ? 'board'
      : entry.stream === 'storage'
      ? 'disk'
      : entry.stream === 'events'
      ? 'events'
      : null;

  return (
    <aside className="log-inspector" aria-label="ログ詳細インスペクタ">
      <div className="log-insp-head">
        <div className="log-insp-badges">
          <span className={`log-lvl-pill lvl-${entry.level}`} style={{ '--lvl-color': lvl.color }}>
            {lvl.label}
          </span>
          <span className="log-stream-pill">{STREAM_LABELS[entry.stream] || entry.stream}</span>
          {entry.compressed && <span className="log-gz-pill">.gz</span>}
        </div>
        <button className="icon-button" aria-label="詳細を閉じる" onClick={onClose}>
          <XMarkIcon />
        </button>
      </div>

      <div className="log-insp-meta">
        <div className="log-insp-time">
          <ClockIcon />
          <span>{formatFullTimestamp(entry.ts || entry.time)}</span>
        </div>
        <div className="log-insp-file" title={entry.file}>
          {entry.file}
          {entry.line > 0 && ` : L${entry.line}`}
        </div>
        <div className="log-insp-summary">{entry.message}</div>
      </div>

      <div className="log-insp-actions">
        <button className="button compact primary" onClick={() => onContext(entry)}>
          前後±10秒を見る
        </button>
        <button className="button compact" onClick={copyJson}>
          {copied ? <CheckIcon /> : <ClipboardDocumentIcon />}
          {copied ? 'コピー済' : 'JSONコピー'}
        </button>
        {targetPage && onJumpPage && (
          <button className="button compact" onClick={() => onJumpPage(targetPage)}>
            関連画面 <ArrowUpRightIcon />
          </button>
        )}
      </div>

      <div className="log-insp-tabs">
        <button className={tab === 'tree' ? 'active' : ''} onClick={() => setTab('tree')}>
          属性・JSONツリー
        </button>
        <button className={tab === 'raw' ? 'active' : ''} onClick={() => setTab('raw')}>
          生JSON
        </button>
        {hasXml && (
          <button className={tab === 'xml' ? 'active' : ''} onClick={() => setTab('xml')}>
            イベントXML
          </button>
        )}
      </div>

      <div className="log-insp-body">
        {tab === 'tree' && (
          <>
            <div className="log-attr-section">
              <div className="log-insp-subhead">構造化属性（+ 絞り込み / − 除外）</div>
              <div className="log-attr-list">
                {attrs.map((a, i) => (
                  <div className="log-attr-row" key={`${a.key}-${i}`}>
                    <span className="log-attr-k">
                      {a.key}
                      {a.fromXml && <em className="log-xml-tag">XML</em>}
                    </span>
                    <span className="log-attr-v" title={a.value}>
                      {a.value}
                    </span>
                    {a.filterField && (
                      <span className="log-attr-ops">
                        <button
                          type="button"
                          title={`${a.filterField}:${a.value} で絞り込む`}
                          aria-label={`${a.key}で絞り込む`}
                          onClick={() => onFilterToken(a.filterField, a.value, false)}
                        >
                          <PlusIcon />
                        </button>
                        <button
                          type="button"
                          title={`-${a.filterField}:${a.value} で除外`}
                          aria-label={`${a.key}を除外`}
                          onClick={() => onFilterToken(a.filterField, a.value, true)}
                        >
                          <MinusIcon />
                        </button>
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
            <div className="log-json-section">
              <div className="log-insp-subhead">JSON ペイロード</div>
              <div className="log-json-tree">
                <JsonNode value={entry.raw} depth={0} />
              </div>
            </div>
          </>
        )}
        {tab === 'raw' && (
          <pre className="log-raw-pre">{JSON.stringify(entry.raw, null, 2)}</pre>
        )}
        {tab === 'xml' && hasXml && (
          <pre className="log-raw-pre">{entry.raw.xml}</pre>
        )}
      </div>
    </aside>
  );
}

export function LogExplorer({ runtime, onJumpPage }) {
  const { E, raw } = useData();
  const baseStartIso = raw.start;
  const baseEndIso = raw.end;

  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [streams, setStreams] = useState(DEFAULT_SYSTEM_STREAMS);
  const [levels, setLevels] = useState([]);
  const [includeProviders, setIncludeProviders] = useState([]);
  const [excludeProviders, setExcludeProviders] = useState([]);
  const [excludePowershell, setExcludePowershell] = useState(true);
  const [sort, setSort] = useState('desc');
  const [offset, setOffset] = useState(0);
  const [zoom, setZoom] = useState(null); // { start, end } in ms
  const [live, setLive] = useState(false);
  const [liveTick, setLiveTick] = useState(0);
  const [showFacets, setShowFacets] = useState(true);
  const [histCollapsed, setHistCollapsed] = useState(false);
  const [context, setContext] = useState(null); // { anchor, radiusSec }

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);

  const inFlightRef = useRef(false);
  const queuedRef = useRef(null);
  const anchorRowRef = useRef(null);

  // Debounce free-text search input
  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(searchInput);
      setOffset(0);
    }, 260);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Live tail polling every 5s when enabled in native mode
  useEffect(() => {
    if (!live || !runtime.native || context) return;
    const id = setInterval(() => setLiveTick(n => n + 1), 5000);
    return () => clearInterval(id);
  }, [live, runtime.native, context]);

  const effectiveQuery = useMemo(() => {
    if (context) {
      const rMs = context.radiusSec * 1000;
      return {
        start: new Date(context.anchor.ts - rMs).toISOString(),
        end: new Date(context.anchor.ts + rMs).toISOString(),
        streams: ALL_STREAMS,
        levels: [],
        search: '',
        includeProviders: [],
        excludeProviders: [],
        excludePowershell,
        sort: 'asc',
        offset: 0,
        limit: 400,
      };
    }
    let startIso = zoom ? new Date(zoom.start).toISOString() : baseStartIso;
    let endIso = zoom ? new Date(zoom.end).toISOString() : baseEndIso;
    if (live && runtime.native && !zoom) {
      const now = new Date();
      endIso = now.toISOString();
      startIso = new Date(now.getTime() - 7_200_000).toISOString();
    }
    return {
      start: startIso,
      end: endIso,
      streams,
      levels,
      search,
      includeProviders,
      excludeProviders,
      excludePowershell,
      sort,
      offset,
      limit: PAGE_SIZE,
    };
  }, [
    context,
    zoom,
    live,
    liveTick,
    runtime.native,
    baseStartIso,
    baseEndIso,
    streams,
    levels,
    search,
    includeProviders,
    excludeProviders,
    excludePowershell,
    sort,
    offset,
  ]);

  const executeQuery = useCallback(
    async q => {
      if (!runtime.queryRawLogs) {
        setData(buildFallbackResult(E, q));
        setError('');
        return;
      }
      if (inFlightRef.current) {
        queuedRef.current = q;
        return;
      }
      inFlightRef.current = true;
      setLoading(true);
      setError('');
      try {
        const res = await runtime.queryRawLogs(q);
        setData(res);
      } catch (e) {
        setError(String(e));
      } finally {
        inFlightRef.current = false;
        setLoading(false);
        if (queuedRef.current) {
          const next = queuedRef.current;
          queuedRef.current = null;
          executeQuery(next);
        }
      }
    },
    [runtime.queryRawLogs, E]
  );

  useEffect(() => {
    executeQuery(effectiveQuery);
  }, [effectiveQuery, executeQuery]);

  // Scroll anchor row into view when entering context mode
  useEffect(() => {
    if (context && anchorRowRef.current) {
      anchorRowRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [context, data?.entries]);

  // Keyboard navigation inside log stream
  useEffect(() => {
    const onKey = ev => {
      if (ev.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target.tagName)) return;
      if (ev.key === 'Escape') {
        if (selected) setSelected(null);
        else if (context) setContext(null);
        return;
      }
      const entries = data?.entries || [];
      if (!entries.length || !selected) return;
      const idx = entries.findIndex(e => e.id === selected.id);
      if (ev.key === 'ArrowDown' && idx >= 0 && idx < entries.length - 1) {
        ev.preventDefault();
        setSelected(entries[idx + 1]);
      } else if (ev.key === 'ArrowUp' && idx > 0) {
        ev.preventDefault();
        setSelected(entries[idx - 1]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [data?.entries, selected, context]);

  const toggleStream = key => {
    setOffset(0);
    setStreams(prev =>
      prev.includes(key) ? (prev.length > 1 ? prev.filter(k => k !== key) : prev) : [...prev, key]
    );
  };

  const toggleLevel = lvl => {
    setOffset(0);
    setLevels(prev => (prev.includes(lvl) ? prev.filter(x => x !== lvl) : [...prev, lvl]));
  };

  const addFilterToken = (field, value, negate) => {
    setContext(null);
    setOffset(0);
    const next = appendFilterToken(searchInput, field, value, negate);
    setSearchInput(next);
    setSearch(next);
  };

  const applyPreset = preset => {
    setContext(null);
    setOffset(0);
    setZoom(null);
    setIncludeProviders([]);
    setExcludeProviders([]);
    if (preset === 'all') {
      setSearchInput('');
      setSearch('');
      setLevels([]);
      setStreams(DEFAULT_SYSTEM_STREAMS);
    } else if (preset === 'errors') {
      setSearchInput('');
      setSearch('');
      setLevels(['error']);
      setStreams(DEFAULT_SYSTEM_STREAMS);
    } else if (preset === 'warn') {
      setSearchInput('');
      setSearch('');
      setLevels(['error', 'warn']);
      setStreams(DEFAULT_SYSTEM_STREAMS);
    } else if (preset === 'power') {
      const q = 'Kernel-Power OR WHEA OR id:41 OR id:6008 OR id:1001 OR id:17 OR id:18 OR id:19';
      setSearchInput(q);
      setSearch(q);
      setLevels([]);
      setStreams(['events', 'power', 'coordinator', 'storage']);
    } else if (preset === 'recorder') {
      setSearchInput('');
      setSearch('');
      setLevels([]);
      setStreams(['coordinator', 'evidence', 'extended', 'maintenance', 'errors', 'sessions']);
    }
  };

  const exportVisible = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      query: effectiveQuery,
      totalMatched: data?.totalMatched ?? 0,
      entries: data?.entries || [],
    };
    if (runtime.native && runtime.exportData) {
      runtime.exportData(payload);
      return;
    }
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'tracekeep-raw-logs.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const entries = data?.entries || [];
  const totalMatched = data?.totalMatched ?? 0;
  const streamFacets = data?.facets?.streams || STREAM_CATALOG;
  const levelCounts = data?.facets?.levels || { error: 0, warn: 0, info: 0, telemetry: 0 };
  const providers = data?.facets?.providers || [];

  const systemStreams = streamFacets.filter(s => s.category === 'system');
  const telemetryStreams = streamFacets.filter(s => s.category === 'telemetry');

  return (
    <div className="log-explorer">
      {/* Top Datadog-style Search & Preset Bar */}
      <div className="log-toolbar">
        <div className="log-search-row">
          <div className="log-search-box">
            <MagnifyingGlassIcon className="log-search-icon" />
            <input
              type="text"
              aria-label="生ログ検索クエリ"
              placeholder='検索... 例: WHEA / id:41 OR stalled / -provider:PowerShell / worker:evidence'
              value={searchInput}
              disabled={Boolean(context)}
              onChange={e => setSearchInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  setSearch(searchInput);
                  setOffset(0);
                }
              }}
            />
            {searchInput && !context && (
              <button
                type="button"
                className="log-search-clear"
                aria-label="検索をクリア"
                onClick={() => {
                  setSearchInput('');
                  setSearch('');
                  setOffset(0);
                }}
              >
                <XMarkIcon />
              </button>
            )}
          </div>
          <div className="log-toolbar-actions">
            <button
              type="button"
              className="button compact"
              disabled={Boolean(context)}
              onClick={() => {
                setOffset(0);
                setSort(s => (s === 'desc' ? 'asc' : 'desc'));
              }}
              title="時系列の並び順を切り替え"
            >
              <ArrowsUpDownIcon />
              {sort === 'desc' ? '新しい順' : '古い順'}
            </button>
            <button
              type="button"
              className={`button compact ${live ? 'live-on' : ''}`}
              disabled={!runtime.native || Boolean(context)}
              onClick={() => {
                setZoom(null);
                setLive(v => !v);
              }}
              title="5秒ごとに最新2時間を自動更新"
            >
              <span className={`dot ${live ? 'live-pulse' : 'muted-dot'}`} />
              ライブ
            </button>
            <button
              type="button"
              className="button compact"
              disabled={loading}
              onClick={() => executeQuery(effectiveQuery)}
              title="再検索"
            >
              <ArrowPathIcon className={loading ? 'spin' : ''} />
              更新
            </button>
            <button
              type="button"
              className="button compact"
              disabled={!entries.length}
              onClick={exportVisible}
              title="表示中のログをJSONで保存"
            >
              <ArrowDownTrayIcon />
              書き出し
            </button>
          </div>
        </div>

        <div className="log-chips-row">
          <button type="button" className="log-chip" onClick={() => applyPreset('all')}>
            標準リセット
          </button>
          <button
            type="button"
            className={`log-chip ${levels.length === 1 && levels[0] === 'error' ? 'active' : ''}`}
            onClick={() => applyPreset('errors')}
          >
            エラーのみ
          </button>
          <button
            type="button"
            className={`log-chip ${levels.length === 2 && levels.includes('error') && levels.includes('warn') ? 'active' : ''}`}
            onClick={() => applyPreset('warn')}
          >
            エラー＋警告
          </button>
          <button type="button" className="log-chip" onClick={() => applyPreset('power')}>
            電源・クラッシュ関連
          </button>
          <button type="button" className="log-chip" onClick={() => applyPreset('recorder')}>
            レコーダー稼働ログ
          </button>
          <button
            type="button"
            className={`log-chip ${excludePowershell ? 'active-mint' : ''}`}
            onClick={() => {
              setOffset(0);
              setExcludePowershell(v => !v);
            }}
          >
            PowerShell除外
            {excludePowershell && (data?.powershellHidden || 0) > 0 && (
              <span className="log-chip-badge">{data.powershellHidden.toLocaleString()}件非表示</span>
            )}
          </button>

          {zoom && !context && (
            <button
              type="button"
              className="log-chip active-amber"
              onClick={() => {
                setZoom(null);
                setOffset(0);
              }}
            >
              ズーム {formatTimeMs(zoom.start).slice(0, 8)}–{formatTimeMs(zoom.end).slice(0, 8)} ×
            </button>
          )}
          {includeProviders.map(p => (
            <button
              key={`inc-${p}`}
              type="button"
              className="log-chip active-mint"
              onClick={() => {
                setOffset(0);
                setIncludeProviders(prev => prev.filter(x => x !== p));
              }}
            >
              発生元: {shortSource(p)} ×
            </button>
          ))}
          {excludeProviders.map(p => (
            <button
              key={`exc-${p}`}
              type="button"
              className="log-chip active-amber"
              onClick={() => {
                setOffset(0);
                setExcludeProviders(prev => prev.filter(x => x !== p));
              }}
            >
              除外: {shortSource(p)} ×
            </button>
          ))}
        </div>
      </div>

      {/* Context Mode Banner */}
      {context && (
        <div className="log-context-banner">
          <div>
            <strong>コンテキスト表示</strong>
            <span>
              {formatFullTimestamp(context.anchor.ts)} の前後 ±{context.radiusSec} 秒（CPU・GPU・基板を含む全ストリーム横断）
            </span>
          </div>
          <div className="log-context-controls">
            {[5, 10, 30].map(sec => (
              <button
                key={sec}
                type="button"
                className={`button compact ${context.radiusSec === sec ? 'primary' : ''}`}
                onClick={() => setContext(c => ({ ...c, radiusSec: sec }))}
              >
                ±{sec}秒
              </button>
            ))}
            <button
              type="button"
              className="button compact"
              onClick={() => setContext(null)}
            >
              元の検索に戻る
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="app-banner error" role="alert">
          <span>{error}</span>
          <button className="button compact" onClick={() => executeQuery(effectiveQuery)}>
            再試行
          </button>
        </div>
      )}

      {/* Datadog-style Mini Histogram */}
      {!context && (
        <LogHistogram
          buckets={data?.histogram}
          collapsed={histCollapsed}
          onToggle={() => setHistCollapsed(v => !v)}
          onZoom={(sMs, eMs) => {
            setLive(false);
            setOffset(0);
            setZoom({ start: sMs, end: eMs });
          }}
        />
      )}

      {/* Main 3-Pane Explorer */}
      <div className={`log-body ${showFacets && !context ? 'with-facets' : ''} ${selected ? 'with-inspector' : ''}`}>
        {showFacets && !context && (
          <aside className="log-facets" aria-label="ログ絞り込みファセット">
            <div className="log-facet-group">
              <div className="log-facet-head">
                <span>重大度 (LEVEL)</span>
                {levels.length > 0 && (
                  <button type="button" className="log-facet-link" onClick={() => { setLevels([]); setOffset(0); }}>
                    解除
                  </button>
                )}
              </div>
              {['error', 'warn', 'info', 'telemetry'].map(lvl => {
                const checked = levels.includes(lvl);
                return (
                  <label key={lvl} className={`log-facet-item ${checked ? 'checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleLevel(lvl)}
                    />
                    <span className="log-facet-dot" style={{ background: LEVEL_META[lvl].color }} />
                    <span className="log-facet-name">{LEVEL_META[lvl].label}</span>
                    <span className="log-facet-count">{(levelCounts[lvl] || 0).toLocaleString()}</span>
                  </label>
                );
              })}
            </div>

            <div className="log-facet-group">
              <div className="log-facet-head">
                <span>イベント・稼働ログ</span>
                <button
                  type="button"
                  className="log-facet-link"
                  onClick={() => {
                    setStreams(DEFAULT_SYSTEM_STREAMS);
                    setOffset(0);
                  }}
                >
                  標準
                </button>
              </div>
              {systemStreams.map(s => {
                const checked = streams.includes(s.key);
                return (
                  <label key={s.key} className={`log-facet-item ${checked ? 'checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleStream(s.key)}
                    />
                    <span className="log-facet-name" title={s.key}>{s.label}</span>
                    <span className="log-facet-count">
                      {s.count !== null && s.count !== undefined ? s.count.toLocaleString() : '—'}
                    </span>
                  </label>
                );
              })}
            </div>

            <div className="log-facet-group">
              <div className="log-facet-head">
                <span>高頻度センサー</span>
                <button
                  type="button"
                  className="log-facet-link"
                  onClick={() => {
                    const allOn = telemetryStreams.every(s => streams.includes(s.key));
                    setStreams(prev =>
                      allOn
                        ? prev.filter(k => !telemetryStreams.some(s => s.key === k))
                        : [...new Set([...prev, ...telemetryStreams.map(s => s.key)])]
                    );
                    setOffset(0);
                  }}
                >
                  {telemetryStreams.every(s => streams.includes(s.key)) ? '全解除' : '全選択'}
                </button>
              </div>
              {telemetryStreams.map(s => {
                const checked = streams.includes(s.key);
                return (
                  <label key={s.key} className={`log-facet-item ${checked ? 'checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleStream(s.key)}
                    />
                    <span className="log-facet-name" title={s.key}>{s.label}</span>
                    <span className="log-facet-count">
                      {s.count !== null && s.count !== undefined ? s.count.toLocaleString() : '—'}
                    </span>
                  </label>
                );
              })}
            </div>

            {providers.length > 0 && (
              <div className="log-facet-group">
                <div className="log-facet-head">
                  <span>発生元 (上位)</span>
                  {(includeProviders.length > 0 || excludeProviders.length > 0) && (
                    <button
                      type="button"
                      className="log-facet-link"
                      onClick={() => {
                        setIncludeProviders([]);
                        setExcludeProviders([]);
                        setOffset(0);
                      }}
                    >
                      解除
                    </button>
                  )}
                </div>
                {providers.slice(0, 18).map(p => {
                  const inc = includeProviders.includes(p.name);
                  const exc = excludeProviders.includes(p.name);
                  return (
                    <div key={p.name} className={`log-provider-item ${inc ? 'checked' : ''} ${exc ? 'excluded' : ''}`}>
                      <button
                        type="button"
                        className="log-provider-main"
                        title={`${p.name} のみに絞る`}
                        onClick={() => {
                          setOffset(0);
                          setExcludeProviders(prev => prev.filter(x => x !== p.name));
                          setIncludeProviders(prev =>
                            prev.includes(p.name) ? prev.filter(x => x !== p.name) : [...prev, p.name]
                          );
                        }}
                      >
                        <span className="log-facet-name">{shortSource(p.name)}</span>
                        <span className="log-facet-count">{p.count.toLocaleString()}</span>
                      </button>
                      <button
                        type="button"
                        className="log-provider-exclude"
                        title={`${p.name} を除外`}
                        aria-label={`${p.name}を除外`}
                        onClick={() => {
                          setOffset(0);
                          setIncludeProviders(prev => prev.filter(x => x !== p.name));
                          setExcludeProviders(prev =>
                            prev.includes(p.name) ? prev.filter(x => x !== p.name) : [...prev, p.name]
                          );
                        }}
                      >
                        <MinusIcon />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </aside>
        )}

        {/* Center Dense Monospace Log Table */}
        <section className="log-stream-pane" aria-label="生ログ一覧">
          <div className="log-stream-meta">
            <div className="log-stream-meta-left">
              {!context && (
                <button
                  type="button"
                  className="log-facet-toggle"
                  onClick={() => setShowFacets(v => !v)}
                  title="ファセットパネルを開閉"
                >
                  <FunnelIcon />
                  {showFacets ? 'ファセットを隠す' : 'ファセット'}
                </button>
              )}
              <span>
                {totalMatched === 0
                  ? '0 件'
                  : `${(offset + 1).toLocaleString()}–${Math.min(offset + entries.length, totalMatched).toLocaleString()} / ${totalMatched.toLocaleString()} 件`}
              </span>
              {data?.durationMs != null && <span className="dim">({data.durationMs} ms)</span>}
              {loading && <span className="log-loading-tag">検索中…</span>}
            </div>
            <span className="dim log-kbd-hint">クリックで生JSON展開 · ↑↓移動 · Esc閉じる</span>
          </div>

          <div className="log-table-wrap">
            <div className="log-table-head">
              <span>時刻</span>
              <span>種別</span>
              <span>発生元</span>
              <span>メッセージ / 要約</span>
            </div>
            {entries.length === 0 ? (
              <div className="log-empty">
                <p>{loading ? 'ログを検索しています…' : '条件に一致するログはありません'}</p>
                <small>
                  左のファセットや検索クエリ、または上部の終了時刻（2時間範囲）を調整してください。
                </small>
              </div>
            ) : (
              <div className="log-rows" role="list">
                {entries.map(entry => {
                  const isSel = selected?.id === entry.id;
                  const isAnchor = context && context.anchor.id === entry.id;
                  return (
                    <button
                      type="button"
                      key={entry.id}
                      ref={isAnchor ? anchorRowRef : null}
                      role="listitem"
                      className={`log-row lvl-${entry.level} ${isSel ? 'selected' : ''} ${isAnchor ? 'anchor' : ''}`}
                      onClick={() => setSelected(entry)}
                    >
                      <span className="log-col-time">{formatTimeMs(entry.ts || entry.time)}</span>
                      <span className={`log-col-stream cat-${entry.stream === 'cpu' || entry.stream === 'board' || entry.stream === 'activity' ? 'tel' : 'sys'}`}>
                        {entry.stream}
                      </span>
                      <span className="log-col-source" title={entry.source}>
                        {shortSource(entry.source)}
                      </span>
                      <span className="log-col-msg">
                        {isAnchor && <em className="log-anchor-badge">基準行</em>}
                        {entry.message}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {!context && totalMatched > PAGE_SIZE && (
            <div className="log-pagination">
              <button
                type="button"
                className="button compact"
                disabled={offset === 0 || loading}
                onClick={() => setOffset(o => Math.max(0, o - PAGE_SIZE))}
              >
                前の {PAGE_SIZE} 件
              </button>
              <span className="dim">
                ページ {Math.floor(offset / PAGE_SIZE) + 1} / {Math.ceil(totalMatched / PAGE_SIZE)}
              </span>
              <button
                type="button"
                className="button compact"
                disabled={!data?.hasMore || loading}
                onClick={() => setOffset(o => o + PAGE_SIZE)}
              >
                次の {PAGE_SIZE} 件
              </button>
            </div>
          )}
        </section>

        {/* Right Slide-in / Docked Inspector */}
        {selected && (
          <LogInspector
            entry={selected}
            onClose={() => setSelected(null)}
            onFilterToken={addFilterToken}
            onContext={entry => setContext({ anchor: entry, radiusSec: 10 })}
            onJumpPage={onJumpPage}
          />
        )}
      </div>
    </div>
  );
}
