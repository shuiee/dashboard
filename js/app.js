/*
 * app.js
 * Wires the replay clock, the live feeds, the rules and the VESPER panel together.
 */
(function () {
  'use strict';
  const F = window.FFOE;
  const cfg = F.config;
  const R = cfg.rules;
  const fmt = F.fmt;
  const $ = id => document.getElementById(id);
  const pad2 = n => String(n).padStart(2, '0');

  const store = {
    get(k) { try { return localStorage.getItem('ffoe.' + k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem('ffoe.' + k, v); } catch (_) { /* private mode */ } },
  };

  const savedWin = store.get('win');
  const S = {
    mode: F.feeds.kind(cfg) === 'none' ? 'replay' : 'live',
    playing: true,
    speed: cfg.replay.speed,
    simT: cfg.replay.startAtS,
    duration: cfg.run.durationS,
    runStartMs: Date.parse(cfg.run.start),
    sel: 0,
    win: savedWin != null && /^(0|600|3600)$/.test(savedWin) ? Number(savedWin) : 3600, // seconds shown; 0 = all
    ackT: -Infinity,
    pods: [],
    events: [],
    csv: null,
    live: null,
    power: true,
    test: false,
    dirty: true,
    scrubbing: false,
    evSig: null,
  };

  /* ================= data setup ================= */
  function makePod(pc, series, label) {
    const tl = F.rules.buildTimeline(pc, series, cfg);
    return {
      cfg: pc, label, series, states: tl.states, events: tl.events,
      rateArr: tl.states.map(s => s.rate30),
      iv: F.rules.intervals(series, tl.states, series.length - 1, pc.fan),
      cond: new F.status.Conditions(series, pc.id, 0).update(),
    };
  }

  function initReplay(csv) {
    const dur = csv ? Math.max(cfg.run.durationS, Math.ceil(csv.durationS)) : cfg.run.durationS;
    S.pods = cfg.pods.map(pc => {
      if (pc.source === 'replay') {
        return csv ? makePod(pc, csv.series, 'CSV replay') : makePod(pc, F.data.buildExp03(cfg), pc.label);
      }
      return makePod(pc, F.data.simulatePod(cfg, pc, dur), pc.label);
    });
    S.duration = Math.max.apply(null, S.pods.map(P => P.series.lastT));
    S.runStartMs = csv && csv.startMs ? csv.startMs : Date.parse(cfg.run.start);
    mergeEvents();
    $('scrub').max = String(S.duration);
    if (csv) S.simT = Math.min(S.duration, 0);
    S.simT = Math.min(S.simT, S.duration);
    S.ackT = S.simT;
    S.evSig = null;
    S.dirty = true;
  }

  function mergeEvents() {
    S.events = [].concat.apply([], S.pods.map(P => P.events.concat(P.cond.events))).sort((a, b) => a.t - b.t);
  }

  /* ================= live ================= */
  /*
   * Live mode: each pod with live: true in config gets its own feed (feeds.js). Readings arrive
   * as epoch ms; the series uses seconds since S.live.originMs, the earliest reading loaded.
   * The baseline comes from meta.loadT, which the operator sets from the bridge (l + Enter).
   */
  function initLive() {
    if (S.live) return;
    S.live = { pods: {}, conn: 'connecting', msg: '', originMs: null, sysEvents: [] };
    cfg.pods.forEach((pc, k) => {
      if (!pc.live) return;
      const LP = {
        k, cfg: Object.assign({}, pc), label: 'Live',
        series: new F.Series(cfg, cfg.cloud.pushS), states: [], events: [], rateArr: [],
        live: true, prev: null, onset: {}, stale: false, meta: {}, ready: false, lastLoadT: undefined,
      };
      LP.cond = new F.status.Conditions(LP.series, pc.id, 0);
      S.live.pods[k] = LP;
      F.feeds.start(cfg, pc.id, {
        onStatus: (state, msg) => onLiveStatus(LP, state, msg),
        onMeta: meta => onLiveMeta(LP, meta),
        onHistory: list => onLiveHistory(LP, list),
        onReading: r => onLiveReading(LP, r),
        // chilling time from readings older than the loaded history, so the counter never resets
        onChillBefore: secs => { LP.cond.setChillBefore(secs); LP.cond.update(); S.evSig = null; S.dirty = true; },
      }).then(feed => { LP.feed = feed; });
    });
    if (!Object.keys(S.live.pods).length) onLiveStatus(null, 'setup', 'No pod has live: true in js/config.js');
  }

  const liveNow = () => (F.feeds.serverNow() - (S.live && S.live.originMs != null ? S.live.originMs : F.feeds.serverNow())) / 1000;
  const liveT = ms => (ms - S.live.originMs) / 1000;

  /*
   * The live connection sometimes drops for a moment while it joins or reconnects. The plate shows
   * OFFLINE at once, but the log (and master caution) only records a drop that lasts 10 seconds.
   */
  function onLiveStatus(LP, state, msg) {
    const L = S.live;
    const pod = LP && LP.cfg.id;
    if (state === 'offline' && L.conn !== 'offline' && !L.dropTimer) {
      L.dropTimer = setTimeout(() => {
        L.dropTimer = null;
        if (L.conn === 'offline' && S.mode === 'live') { L.dropLogged = true; logSys('CAUT', 'Lost connection to the database', pod); }
      }, 10000);
    }
    if (state === 'online') {
      clearTimeout(L.dropTimer); L.dropTimer = null;
      if (L.dropLogged) { L.dropLogged = false; logSys('INFO', 'Connection restored', pod); }
    }
    L.conn = state;
    L.msg = msg || '';
    S.dirty = true;
  }

  function onLiveMeta(LP, meta) {
    LP.meta = meta || {};
    if (LP.ready && LP.meta.loadT !== LP.lastLoadT) { applyLiveBaseline(LP); rebuildLive(LP); }
    S.dirty = true;
  }

  function onLiveHistory(LP, list) {
    const L = S.live;
    if (L.originMs == null) L.originMs = list.length ? list[0].t : F.feeds.serverNow();
    for (const r of list) LP.series.push({ t: liveT(r.t), raw: r.ppb, temp: r.temp, rh: r.rh, fan: 0 });
    LP.ready = true;
    applyLiveBaseline(LP);
    rebuildLive(LP);
  }

  function onLiveReading(LP, r) {
    if (S.live.originMs == null) S.live.originMs = r.t;
    const series = LP.series;
    const t = liveT(r.t);
    if (t <= series.lastT) return; // duplicate or out of order
    const i = series.push({ t, raw: r.ppb, temp: r.temp, rh: r.rh, fan: 0 });
    if (series.loadT == null && !LP.autoBase && t - series.t[0] >= 60) { applyLiveBaseline(LP); rebuildLive(LP); return; }
    const st = F.rules.evaluate(series, i, LP.cfg, cfg, LP.prev, null);
    F.rules.diffEvents(LP.cfg, series, LP.prev, st, LP.events, LP.onset, cfg);
    st.onset = Object.assign({}, LP.onset);
    LP.states.push(st);
    LP.rateArr.push(st.rate30);
    LP.prev = st;
    LP.cond.update();
    S.dirty = true;
  }

  /** Baseline = the two minutes before the load mark; before any mark, the first minute (provisional). */
  function applyLiveBaseline(LP) {
    const s = LP.series;
    LP.lastLoadT = LP.meta.loadT;
    if (!s.length) return;
    if (LP.meta.loadT) {
      const t = liveT(LP.meta.loadT);
      if (!s.setBaseline(t - 120, t - 2, t)) s.setBaseline(t, t + 60, t); // no data before the mark: use the first minute after
    } else if (s.lastT - s.t[0] >= 60) {
      s.setBaseline(s.t[0], s.t[0] + 60, null);
      LP.autoBase = true;
    }
  }

  function rebuildLive(LP) {
    const tl = F.rules.buildTimeline(LP.cfg, LP.series, cfg);
    LP.states = tl.states;
    LP.events = tl.events;
    LP.rateArr = tl.states.map(s => s.rate30);
    LP.prev = tl.states[tl.states.length - 1] || null;
    LP.onset = LP.prev ? Object.assign({}, LP.prev.onset) : {};
    LP.cond.update();
    S.evSig = null;
    S.dirty = true;
  }

  function logSys(sev, text, podId) {
    if (!S.live) return;
    S.live.sysEvents.push({ t: liveNow(), pod: podId || 'POD-1', sev, text });
    S.evSig = null;
    S.dirty = true;
  }

  /* ================= what each pod is doing ================= */
  function now() { return S.mode === 'live' ? liveNow() : S.simT; }

  /** Wall-clock ms of series time t. */
  function wallMs(t) {
    if (S.mode === 'replay') return S.runStartMs + t * 1000;
    const o = S.live && S.live.originMs;
    return o != null ? o + t * 1000 : F.feeds.serverNow();
  }
  const gmtTime = ms => fmt.gmt(ms).slice(4); // HH:MM:SS

  function view(k) {
    const pc = cfg.pods[k];
    if (S.mode === 'live') {
      const LP = S.live && S.live.pods[k];
      if (!LP) return { pc, offline: true, noSensor: true, now: liveNow() };
      if (!LP.series.length) return { pc: LP.cfg, offline: true, noSignal: true, now: liveNow() };
    }
    const P = S.mode === 'live' ? S.live.pods[k] : S.pods[k];
    const t = now();
    const i = P.series.indexAt(t);
    let st = i >= 0 ? P.states[i] : null;
    if (st) {
      const stale = S.mode === 'live' && t - P.series.lastT > R.staleFactor * P.series.nominalDt;
      if (stale) st = F.rules.applyContext(Object.assign({}, st), { stale });
    }
    return { pc: P.cfg || pc, P, i, st, now: t, cond: P.cond.at(i) };
  }

  /** 'wait' | 'soon' | 'ready' | 'now' | 'spoiled', or null when nothing is loaded. */
  function stageOf(v) {
    if (!v || v.offline || !v.st || !v.st.loaded || v.st.stage == null) return null;
    if (v.st.flags.CAM === 'warning') return 'spoiled';
    return cfg.eat.stages[v.st.stage].key;
  }

  /** Eat order: most ripe stage first, then fastest ripening. */
  function eatOrder(views) {
    const score = v => (v.st.flags.CAM === 'warning' ? 9 : v.st.stage);
    const rate = v => (Number.isFinite(v.st.rate30) ? v.st.rate30 : -Infinity);
    const rank = {};
    views.map((v, k) => ({ k, v }))
      .filter(o => stageOf(o.v) != null)
      .sort((a, b) => score(b.v) - score(a.v) || rate(b.v) - rate(a.v))
      .forEach((o, n) => { rank[o.k] = n + 1; });
    return rank;
  }

  function ventState(v) {
    if (v.offline || !v.st) return null;
    const st = v.st, pc = v.pc;
    if (st.fan) return 'FAN ON';
    if (st.vent.advised && !pc.fan) return 'VENT NEEDED';
    return null;
  }

  const ordinal = n => n + (n === 1 ? 'ST' : n === 2 ? 'ND' : n === 3 ? 'RD' : 'TH');

  /* ================= panel build ================= */
  const setText = (el, s) => { if (el.textContent !== s) el.textContent = s; };
  const setHtml = (el, s) => { if (el._h !== s) { el._h = s; el.innerHTML = s; } };
  const setAttr = (el, a, v) => { if (el.getAttribute(a) !== v) el.setAttribute(a, v); };

  const L = F.LIMITS, ST = F.status;
  const estTag = path => (F.LIMITS_EST.includes(path) ? ' <span class="est">est.</span>' : '');

  function buildScreen() {
    S.ethSeg = new F.charts.Readout($('ethSeg'), 76);
    S.trace = new F.charts.Trace($('ethPlot'));
    S.gTemp = new F.charts.Gauge($('gTemp'), {
      name: 'TEMPERATURE', unit: '°C', lo: -5, hi: 35, band: L.temp.green,
      ticks: [L.temp.redAbove, L.temp.green[1], L.temp.green[0], L.temp.freezeBelow].map(v => ({ v, label: String(v) })),
    });
    S.gRh = new F.charts.Gauge($('gRh'), {
      name: 'HUMIDITY', unit: '%RH', lo: 70, hi: 100, band: L.rh.green,
      ticks: [{ v: L.rh.redAbove, label: '' }, { v: L.rh.green[1], label: String(L.rh.green[1]) }, { v: L.rh.green[0], label: String(L.rh.green[0]) }, { v: L.rh.redBelow, label: String(L.rh.redBelow) }],
    });
    S.pod = new F.Pod($('holo'));
    // lamps: one per measure, plus the fan
    const box = $('lamps');
    S.lampEls = {};
    [['temp', 'TEMP'], ['rh', 'RH'], ['dew', 'DEW'], ['eth', 'C2H4'], ['fan', 'FAN']].forEach(([key, label]) => {
      const d = document.createElement('div');
      d.className = 'lampx';
      d.innerHTML = '<span class="lamp" aria-hidden="true"></span><span>' + label + '</span>';
      box.appendChild(d);
      S.lampEls[key] = { lamp: d.firstChild, wrap: d, label };
    });
    // the limits in use, with est. tags, and where they come from
    $('limits').innerHTML =
      '<p><b>T</b> GREEN ' + L.temp.green[0] + '-' + L.temp.green[1] + ' °C · RED &gt;' + L.temp.redAbove + ' ' + L.temp.redAboveSustainMin + ' MIN, &lt;' +
        L.temp.chillBelow + ' ' + L.temp.chillRedAfterH + ' H TOTAL' + estTag('temp.chillRedAfterH') + ', &lt;' + L.temp.freezeBelow + '</p>' +
      '<p><b>RH</b> GREEN ' + L.rh.green[0] + '-' + L.rh.green[1] + '% · RED &lt;' + L.rh.redBelow + ' ' + L.rh.redBelowSustainMin + ' MIN' + estTag('rh.redBelowSustainMin') +
        ', &gt;' + L.rh.redAbove + ' ' + L.rh.redAboveSustainMin / 60 + ' H' + estTag('rh.redAboveSustainMin') + '</p>' +
      '<p><b>DEW</b> RED MARGIN &lt;' + L.dewPointMargin.redBelow + ' °C · AMBER &lt;' + L.dewPointMargin.amberBelow + estTag('dewPointMargin.amberBelow') +
        ' · HOLD ' + L.debounceMin + ' MIN' + estTag('debounceMin') + '</p>' +
      '<p class="src">' + F.LIMITS_SOURCE + '</p>';
    $('ethLim').innerHTML = 'AMBER &gt;' + L.ethylene.amberAbove + ' · RED &gt;' + L.ethylene.redAbove + ' FOR ' + L.ethylene.redSustainMin + ' MIN' +
      estTag('ethylene.redSustainMin') + ' · FAN ON +' + L.ethylene.fanOn + ' / OFF +' + L.ethylene.fanOff;
  }

  function buildPodKeys() {
    const box = $('podKeys');
    box.innerHTML = '';
    S.podEls = cfg.pods.map((pc, k) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pb pod';
      b.setAttribute('role', 'tab');
      b.innerHTML = '<span class="lamp" aria-hidden="true"></span><span>' + pad2(k + 1) + '</span>';
      b.addEventListener('click', () => select(k));
      box.appendChild(b);
      return b;
    });
  }

  /* ================= render ================= */
  /** Time window [t0, t1] on the series clock, and the three axis labels under each log. */
  function windowOf(P, t) {
    if (S.win > 0) {
      const lab = s => (s >= 3600 ? s / 3600 + ' H' : s / 60 + ' MIN');
      return { x: [t - S.win, t], axis: ['-' + lab(S.win), '-' + (S.win / 2 >= 3600 ? lab(S.win / 2) : S.win / 120 + (S.win >= 3600 ? ' MIN' : '')), 'NOW'] };
    }
    const t0 = S.mode === 'replay' ? 0 : (P && P.series.length ? P.series.t[0] : 0);
    const t1 = S.mode === 'replay' ? S.duration : Math.max(t, t0 + 600);
    const atNow = t >= t1 - 1;
    return { x: [t0, t1], axis: [fmt.metShort(t0), fmt.metShort((t0 + t1) / 2), atNow ? 'NOW' : fmt.metShort(t1)] };
  }

  function clipIntervals(P, iEnd, t) {
    if (P.live) return F.rules.intervals(P.series, P.states, iEnd, P.cfg.fan);
    const clip = list => list.filter(([a]) => a <= t).map(([a, b]) => [a, Math.min(b, t)]);
    return { on: clip(P.iv.on), adv: clip(P.iv.adv) };
  }

  function liveEmptyMsg(v) {
    if (v.noSensor) return 'NO SENSOR ON THIS POD';
    if (S.mode !== 'live' || !S.live) return 'WAITING FOR DATA';
    if (S.live.conn === 'setup') return 'LIVE DATA NOT SET UP · SEE SETUP.MD';
    if (S.live.conn === 'connecting') return 'CONNECTING';
    if (S.live.conn === 'offline' || S.live.conn === 'error') return 'NO CONNECTION';
    return 'WAITING FOR THE FIRST READING';
  }

  const padTo = (s, w) => (s.length < w ? ' '.repeat(w - s.length) + s : s);

  /** Colour of each measure and of the pod, from its condition status (status.js). */
  function colorsOf(v) {
    const c = !v.offline && v.cond;
    const col = k => (c ? ST.COLOR[c.m[k].s] : 'off');
    return { temp: col('temp'), rh: col('rh'), dew: col('dew'), eth: col('eth'), pod: c ? ST.COLOR[c.overall] : 'off' };
  }

  /** Ethylene above baseline for every sample: the configured pod baseline, or the load-mark one. */
  function ethSeries(P) {
    const B = F.POD_BASELINE_PPB[P.cfg.id];
    if (typeof B !== 'number') return P.series.delta;
    if (!P._eth || P._eth.n !== P.series.length || P._eth.B !== B) P._eth = { n: P.series.length, B, y: P.series.raw.map(r => r - B) };
    return P._eth.y;
  }

  const word = (k, c) => (c ? ST.WORD[c.m[k].s] : 'NO DATA');
  const colorSpan = (color, text) => '<span class="c-' + color + '">' + text + '</span>';

  /** Ethylene: the big readout (1 minute average above baseline) and the live graph. */
  function renderEth(v, cols) {
    const t = v.now, c = v.cond;
    const w = windowOf(v.P, t);
    setText($('ax0'), w.axis[0]); setText($('ax1'), w.axis[1]); setText($('ax2'), w.axis[2]);
    const none = v.offline || !v.P || !v.P.series.length || !c || !Number.isFinite(c.E);
    let r = { min: NaN, max: NaN };
    const E = L.ethylene;
    if (none) {
      S.trace.plot({ x: w.x, iEnd: -1, msg: liveEmptyMsg(v) });
    } else {
      const s = v.P.series, iEnd = s.indexAt(t);
      r = S.trace.plot({
        t: s.t, y: ethSeries(v.P), iEnd, x: w.x, minSpan: 80, dec: 0, color: cols.eth === 'off' ? 'green' : cols.eth,
        loadT: s.loadT, fans: clipIntervals(v.P, iEnd, t).on, include: [0, E.fanOn + 15],
        lines: [{ v: E.fanOn, label: 'FAN ON +' + E.fanOn }, { v: E.fanOff, label: 'FAN OFF +' + E.fanOff, below: true }],
        bands: [{ lo: 0, hi: E.noiseBand, label: 'WITHIN SENSOR NOISE' }],
      });
    }
    if (S.test) S.ethSeg.set('8888', 'green', 'Lamp test');
    else if (none) S.ethSeg.set('----', 'off', 'Ethylene, no data');
    else {
      const d = Math.max(-999, Math.min(9999, Math.round(c.E)));
      S.ethSeg.set(padTo(String(d), 4), cols.eth, 'DGS2 ethylene equivalent, ' + d + ' ppb above baseline, ' + word('eth', c));
    }
    setHtml($('ethWord'), S.test ? '' : colorSpan(cols.eth, none ? (v.noSensor ? 'NO SENSOR' : 'NO SIGNAL') : word('eth', c)));
    setText($('ethMm'), 'MIN ' + fmt.num(r.min, 0) + ' · MAX ' + fmt.num(r.max, 0) + ' · ' + (S.win ? w.axis[0].slice(1) : 'ALL'));
  }

  /** Temperature and humidity gauges: value, status, chilling time, dew point and the sensor note. */
  function renderGauges(v, cols) {
    const c = !v.offline && v.cond;
    const tOk = c && Number.isFinite(c.T), hOk = c && Number.isFinite(c.H);
    const tStr = S.test ? '88.8' : tOk ? padTo(c.T.toFixed(1), 4) : '--.-';
    const hStr = S.test ? '88.8' : hOk ? padTo(c.H.toFixed(1), 4) : '--.-';
    const line = (cls, html) => '<span class="small ' + cls + '">' + html + '</span>';
    const tLines = c ? line('', colorSpan(cols.temp, word('temp', c))) +
      line('', 'CHILL &lt;' + L.temp.chillBelow + ' °C: ' + (c.chillS < 60 ? 'NONE' : ST.dur(c.chillS).toUpperCase())) : '';
    const hLines = c ? line('', colorSpan(cols.rh, word('rh', c))) +
      line('', colorSpan(cols.dew, 'DEW ' + (Number.isFinite(c.dp) ? c.dp.toFixed(1) + ' °C' : '--'))) +
      line('', colorSpan(cols.dew, 'MARGIN ' + (Number.isFinite(c.margin) ? c.margin.toFixed(1) + ' °C' : '--'))) +
      (c.sensorNote ? line('g-note', 'SENSOR NEAR ITS RATED LIMIT, READING LESS RELIABLE') : '') : '';
    S.gTemp.set(tOk ? c.T : NaN, S.test ? 'green' : cols.temp, tStr,
      tOk ? 'Temperature ' + c.T.toFixed(1) + ' C, ' + word('temp', c) : 'Temperature, no data', tLines, S.test);
    S.gRh.set(hOk ? c.H : NaN, S.test ? 'green' : cols.rh, hStr,
      hOk ? 'Humidity ' + c.H.toFixed(1) + ' percent, ' + word('rh', c) : 'Humidity, no data', hLines, S.test);
  }

  /** The pod's overall status, its four measures and the reasons, worst first. */
  function renderCondition(v, cols) {
    const c = !v.offline && v.cond;
    const s = S.test ? ST.GREEN : c ? c.overall : ST.NONE;
    const words = { [ST.GREEN]: 'GREEN · IDEAL', [ST.AMBER]: 'AMBER · AGEING FASTER THAN IDEAL', [ST.RED]: 'RED · DAMAGE LIKELY', [ST.NONE]: 'NO DATA' };
    setAttr($('condBar'), 'data-s', String(s));
    setText($('condWord'), words[s]);
    const Lm = S.lampEls;
    for (const k of ST.MEASURES) {
      const col = S.test ? 'green' : cols[k] === 'off' ? '' : cols[k];
      setAttr(Lm[k].lamp, 'data-c', col);
      setAttr(Lm[k].wrap, 'aria-label', ST.NAMES[k] + ' ' + (c ? word(k, c) : 'no data'));
    }
    const vs = ventState(v);
    const fan = S.test ? 'blue' : vs === 'FAN ON' ? 'blue' : vs === 'VENT NEEDED' ? 'amber' : '';
    setAttr(Lm.fan.lamp, 'data-c', fan);
    setAttr(Lm.fan.wrap, 'aria-label', 'Fan ' + (fan === 'blue' ? 'on' : fan === 'amber' ? 'vent needed' : 'off'));
    setText($('condPod'), 'POD ' + pad2(S.sel + 1));
    const list = c ? ST.reasons(c) : [];
    const html = !c ? '<li class="rs none">' + (v.noSensor ? 'NO SENSOR ON THIS POD' : 'NO READINGS YET') + '</li>'
      : list.length ? list.map(x => '<li class="rs" data-s="' + x.s + '" title="' + x.text.replace(/"/g, '&quot;') + '"><span class="lamp sm" data-c="' + ST.COLOR[x.s] + '"></span><span>' + x.text + '</span></li>').join('')
      : '<li class="rs none"><span class="lamp sm" data-c="green"></span><span>All four measures in the green</span></li>';
    setHtml($('reasons'), html);
  }

  function renderHolo(v, cols) {
    const stage = stageOf(v);
    const wordS = v.noSensor ? 'NO SENSOR' : v.offline ? 'NO SIGNAL' : !v.st ? 'NO DATA' : !v.st.loaded ? 'EMPTY'
      : stage === 'spoiled' ? 'CHECK' : cfg.eat.stages[v.st.stage].word.toUpperCase();
    const vs = ventState(v);
    S.pod.update({
      id: 'POD ' + pad2(S.sel + 1), word: wordS, on: S.power, test: S.test,
      gas: v.cond && !v.offline ? v.cond.E : NaN, color: S.test ? 'green' : cols.eth,
      fan: S.test || vs === 'FAN ON', vent: vs === 'VENT NEEDED', noFan: !v.pc.fan,
    });
    setText($('holoState'), wordS);
  }

  function renderStatus(v, rank) {
    const k = S.sel;
    let s = 'POD ' + pad2(k + 1); // the panel never says what is inside a pod
    if (v.noSensor) s += ' · NO SENSOR';
    else if (v.offline) s += ' · NO SIGNAL';
    else if (v.st) {
      const stage = stageOf(v);
      s += ' · ' + (stage === 'spoiled' ? 'CHECK' : !v.st.loaded ? 'EMPTY' : cfg.eat.stages[v.st.stage].word.toUpperCase());
      const vs = ventState(v);
      if (vs) s += ' · ' + vs;
      if (rank[k]) s += ' · EAT ORDER ' + rank[k];
    }
    setText($('stPod'), s);
    setText($('clk'), 'GMT ' + fmt.gmt(S.mode === 'live' ? F.feeds.serverNow() : S.runStartMs + S.simT * 1000));
    setText($('stRate'), (S.mode === 'live' ? cfg.cloud.pushS : cfg.run.sampleS) + ' S AVG');
  }

  function renderPlates() {
    let html;
    if (S.mode === 'replay') {
      html = '<span><span class="c-red">SIM</span> UNIT · NOT FLIGHT</span>';
    } else {
      const L = S.live;
      const pods = Object.values(L.pods);
      const last = pods.reduce((m, LP) => Math.max(m, LP.series.length ? LP.series.lastT : -Infinity), -Infinity);
      const age = liveNow() - last;
      const practice = F.feeds.kind(cfg) === 'practice';
      let word, cls, tail;
      if (L.conn === 'setup') { word = 'NOT SET UP'; cls = 'c-red'; tail = 'SEE SETUP.MD'; }
      else if (L.conn === 'offline' || L.conn === 'error') { word = 'OFFLINE'; cls = 'c-red'; tail = 'NO DATABASE LINK'; }
      else if (!Number.isFinite(last)) { word = L.conn === 'connecting' ? 'CONNECTING' : 'NO SIGNAL'; cls = 'c-red'; tail = 'BRIDGE NOT SENDING'; }
      else if (age > R.staleFactor * cfg.cloud.pushS) { word = 'STALE'; cls = 'c-amber'; tail = 'LAST READING ' + fmt.dur(age).toUpperCase(); }
      else { word = practice ? 'PRACTICE' : 'LIVE'; cls = practice ? 'c-amber' : 'c-green'; tail = 'LAST READING ' + fmt.dur(Math.max(0, age)).toUpperCase(); }
      html = '<span><span class="' + cls + '">' + word + '</span> UNIT · ' + tail + '</span>';
    }
    setHtml($('unitMode'), html);
    const LP = S.mode === 'live' && S.live && S.live.pods[S.sel];
    setText($('unitSensor'), cfg.sensor.model + (LP && LP.meta.serial ? ' · SN ' + LP.meta.serial : ''));
  }

  function renderPodKeys(views, rank) {
    // each key's lamp is that pod's overall condition: green, amber or red
    views.forEach((v, k) => {
      const b = S.podEls[k];
      const col = colorsOf(v).pod;
      setAttr(b, 'aria-selected', String(k === S.sel));
      setAttr(b.firstChild, 'data-c', S.test ? 'green' : col === 'off' ? '' : col);
      const cond = v.noSensor ? 'no sensor' : v.offline ? 'no signal' : v.cond ? ST.WORD[v.cond.overall].toLowerCase() : 'no data';
      const label = 'POD ' + pad2(k + 1) + ': condition ' + cond + (rank[k] ? ', eat ' + ordinal(rank[k]).toLowerCase() : '');
      setAttr(b, 'aria-label', label);
      setAttr(b, 'title', label);
    });
  }

  function currentEvents() {
    if (S.mode === 'replay') {
      let lo = 0, hi = S.events.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (S.events[mid].t <= S.simT) lo = mid + 1; else hi = mid; }
      return S.events.slice(0, lo);
    }
    if (!S.live) return [];
    return [].concat.apply(S.live.sysEvents, Object.values(S.live.pods).map(LP => LP.events.concat(LP.cond.events))).sort((a, b) => a.t - b.t);
  }

  function renderEvents(all) {
    const id = cfg.pods[S.sel].id;
    const list = all.filter(e => e.pod === id);
    const sig = S.mode + ':' + id + ':' + list.length + ':' + S.runStartMs;
    if (sig === S.evSig) return;
    S.evSig = sig;
    const ol = $('evList');
    ol.textContent = '';
    if (!list.length) {
      const li = document.createElement('li');
      li.className = 'ev-empty';
      li.textContent = S.mode === 'live' && S.sel === 0 ? 'NO EVENTS YET. TYPE L IN THE BRIDGE WHEN THE PRODUCE GOES IN.' : 'NO EVENTS YET.';
      ol.appendChild(li);
      return;
    }
    for (let n = list.length - 1, c = 0; n >= 0 && c < 8; n--, c++) {
      const e = list[n];
      const li = document.createElement('li');
      li.className = 'ev';
      li.dataset.sev = e.sev;
      const tm = document.createElement('span'); tm.className = 'tm'; tm.textContent = gmtTime(wallMs(e.t));
      const tx = document.createElement('span'); tx.className = 'tx2'; tx.textContent = e.text.toUpperCase(); tx.title = e.text;
      li.append(tm, tx);
      ol.appendChild(li);
    }
    fitEvents();
  }

  /** Shows only the events that fit whole, so no line is cut off at the edge of the screen. */
  function fitEvents() {
    const ol = $('evList');
    const h = ol.clientHeight;
    [...ol.children].forEach(li => { li.hidden = false; });
    [...ol.children].forEach(li => { if (li.offsetTop - ol.offsetTop + li.offsetHeight > h + 1) li.hidden = true; });
  }

  function renderMaster(events) {
    let lit = '';
    for (let n = events.length - 1; n >= 0; n--) {
      const e = events[n];
      if (e.t <= S.ackT) break;
      if (e.sev === 'WARN') { lit = 'warning'; break; }
      if (e.sev === 'CAUT') lit = 'caution';
    }
    if (S.test) lit = 'caution';
    const m = $('btnMaster');
    if ((m.dataset.lit || '') !== lit) {
      m.dataset.lit = lit;
      m.dataset.flash = lit && !S.test ? '1' : '0';
      m.innerHTML = lit === 'warning' ? 'MASTER<br>WARNING' : 'MASTER<br>CAUTION';
      m.setAttribute('aria-label', lit && !S.test ? 'Master ' + lit + ', press to acknowledge' : 'Master caution, no new alerts');
    }
  }

  function renderReplay() {
    const hide = S.mode !== 'replay';
    if ($('replay').hidden !== hide) { $('replay').hidden = hide; fitEvents(); }
    if (S.mode !== 'replay') return;
    setText($('replayT'), fmt.met(S.simT));
    setText($('replayName'), S.csv ? S.csv.name.replace(/\.(csv|txt)$/i, '').toUpperCase().slice(0, 18) : 'EXP-03');
    if (!S.scrubbing) $('scrub').value = String(Math.round(S.simT));
  }

  function updateUI() {
    const views = cfg.pods.map((_, k) => view(k));
    const v = views[S.sel];
    const rank = eatOrder(views);

    if (S.mode === 'live' && S.live) {
      Object.values(S.live.pods).forEach(LP => {
        const stale = LP.series.length > 0 && liveNow() - LP.series.lastT > R.staleFactor * LP.series.nominalDt;
        if (stale !== LP.stale) {
          LP.stale = stale;
          logSys(stale ? 'CAUT' : 'INFO', stale ? 'No new sensor data' : 'Sensor data resumed', LP.cfg.id);
        }
      });
    }

    const events = currentEvents();
    renderPlates();
    renderStatus(v, rank);
    const cols = S.test ? { eth: 'green', temp: 'green', rh: 'green', dew: 'green', pod: 'green' } : colorsOf(v);
    renderCondition(v, cols);
    renderEth(v, cols);
    renderGauges(v, cols);
    renderHolo(v, cols);
    renderPodKeys(views, rank);
    renderEvents(events);
    renderMaster(events);
    renderReplay();
  }

  /* ================= interaction ================= */
  function select(k) {
    S.sel = k;
    S.evSig = null;
    S.dirty = true;
  }

  function syncPlay() {
    const b = $('btnPlay');
    b.textContent = S.playing ? 'HOLD' : 'RUN';
    b.setAttribute('aria-label', S.playing ? 'Hold replay' : 'Run replay');
  }

  function setPressed(groupId, attr, value) {
    $(groupId).querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset[attr] === String(value))));
  }

  function setMode(m) {
    if (m === S.mode) return;
    S.mode = m;
    if (m === 'live') initLive();
    setPressed('modeSeg', 'mode', m);
    S.ackT = now();
    S.ackWall = Date.now();
    S.evSig = null;
    S.runStartMs = m === 'live' ? (S.live.originMs || Date.now()) : (S.csv && S.csv.startMs ? S.csv.startMs : Date.parse(cfg.run.start));
    S.dirty = true;
  }

  function setWin(w) {
    S.win = w;
    store.set('win', String(w));
    setPressed('winSeg', 'win', w);
    S.dirty = true;
  }

  function lampTest() {
    if (!S.power) return;
    clearTimeout(lampTest.t);
    S.test = true; S.dirty = true;
    lampTest.t = setTimeout(() => { S.test = false; S.dirty = true; }, 1200);
  }

  function setPower(on) {
    S.power = on;
    clearTimeout(lampTest.t); S.test = false;
    $('stage').classList.toggle('off', !on);
    const b = $('btnPower');
    b.setAttribute('aria-checked', String(on));
    $('rkLed').dataset.c = on ? 'green' : '';
    $('onTx').className = on ? 'on' : '';
    $('offTx').className = on ? '' : 'on';
    if (on) lampTest();
    S.dirty = true;
  }

  function notice(text) {
    let el = $('note');
    if (!el) { el = document.createElement('p'); el.id = 'note'; el.className = 'note'; el.setAttribute('role', 'status'); $('stage').appendChild(el); }
    el.textContent = text;
    clearTimeout(notice.t);
    notice.t = setTimeout(() => { el.textContent = ''; }, 9000);
  }

  function markLoad() {
    if (S.mode === 'replay') {
      const P = S.pods[S.sel];
      const t = S.simT;
      if (!P.series.setBaseline(t - 120, t - 2, t)) { notice('NEED READINGS BEFORE THIS POINT TO SET A BASELINE'); return; }
      Object.assign(P, makePod(P.cfg, P.series, P.label));
      mergeEvents();
      S.evSig = null;
      notice(P.cfg.id + ' LOAD MARKED AT ' + fmt.met(t));
    } else {
      notice('IN LIVE MODE, MARK THE LOAD IN THE BRIDGE: TYPE L AND PRESS ENTER');
    }
    S.dirty = true;
  }

  async function loadCsvFile(file) {
    try {
      const text = await file.text();
      const parsed = F.data.parseCsv(text, cfg);
      S.csv = { name: file.name, rows: parsed.rows, startMs: parsed.startMs };
      if (S.mode !== 'replay') setMode('replay');
      initReplay(parsed);
      S.playing = false; syncPlay();
      notice('LOADED ' + file.name.toUpperCase() + ' · ' + parsed.rows + ' ROWS. SCRUB TO THE LOAD AND PRESS M');
    } catch (e) {
      notice('CSV NOT LOADED: ' + e.message);
    }
  }

  function bind() {
    $('modeSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode); });
    $('winSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setWin(Number(b.dataset.win)); });
    $('speedSeg').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      S.speed = Number(b.dataset.speed); setPressed('speedSeg', 'speed', S.speed);
    });
    $('btnPlay').addEventListener('click', () => {
      if (!S.playing && S.simT >= S.duration) S.simT = 0;
      S.playing = !S.playing; syncPlay();
    });
    const scrub = $('scrub');
    scrub.addEventListener('pointerdown', () => { S.scrubbing = true; });
    scrub.addEventListener('pointerup', () => { S.scrubbing = false; });
    scrub.addEventListener('input', () => { S.simT = Number(scrub.value); S.ackT = S.simT; S.dirty = true; });
    $('btnMaster').addEventListener('click', () => { S.ackT = now(); S.ackWall = Date.now(); S.dirty = true; });
    $('btnTest').addEventListener('click', lampTest);
    $('btnPower').addEventListener('click', () => setPower(!S.power));

    // Drag a CSV anywhere
    let dragDepth = 0;
    window.addEventListener('dragenter', e => { if (e.dataTransfer && [].includes.call(e.dataTransfer.types, 'Files')) { dragDepth++; $('drop').hidden = false; } });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop').hidden = true; });
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => {
      e.preventDefault(); dragDepth = 0; $('drop').hidden = true;
      const f = e.dataTransfer.files[0]; if (f) loadCsvFile(f);
    });

    window.addEventListener('keydown', e => {
      if (e.target.closest('input, select, textarea')) return;
      if (e.key === ' ' && S.mode === 'replay') { e.preventDefault(); $('btnPlay').click(); }
      if (/^[1-4]$/.test(e.key)) select(Number(e.key) - 1);
      if (e.key === 'm' || e.key === 'M') markLoad();
      if (S.mode === 'replay' && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        S.simT = Math.max(0, Math.min(S.duration, S.simT + (e.key === 'ArrowRight' ? 300 : -300)));
        S.ackT = S.simT; S.dirty = true;
      }
    });

    window.addEventListener('resize', () => { fit(); fitEvents(); });
  }

  /** Scales the 1376 x 800 panel to fill the window, with a margin like the reference. */
  function fit() {
    const s = Math.min(window.innerWidth / 1440, window.innerHeight / 864);
    $('stage').style.setProperty('--s', String(Math.max(0.3, s)));
  }

  /* ================= loop ================= */
  let last = performance.now(), lastUi = 0;
  function frame(ts) {
    const dt = Math.min(0.5, (ts - last) / 1000);
    last = ts;
    if (S.mode === 'replay' && S.playing) {
      S.simT = Math.min(S.duration, S.simT + dt * S.speed);
      if (S.simT >= S.duration) { S.playing = false; syncPlay(); }
      S.dirty = true;
    }
    if (S.mode === 'live' && ts - lastUi > 500) S.dirty = true;
    if (S.dirty && ts - lastUi > 60) {
      lastUi = ts;
      S.dirty = false;
      updateUI();
    }
    requestAnimationFrame(frame);
  }

  /* ================= start ================= */
  S.ackWall = Date.now();
  initReplay(null);
  buildScreen();
  buildPodKeys();
  bind();
  fit();
  setPressed('speedSeg', 'speed', S.speed);
  setPressed('winSeg', 'win', S.win);
  syncPlay();
  // Open live when a feed is configured (or ?feed=practice); otherwise the labelled simulation.
  const startMode = S.mode;
  S.mode = 'replay';
  if (startMode === 'live') setMode('live');
  setPower(true); // runs the lamp test, like the reference panel on power-up
  requestAnimationFrame(frame);

  F.app = { state: S };
})();
