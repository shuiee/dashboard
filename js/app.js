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
    S.events = [].concat.apply([], S.pods.map(P => P.events)).sort((a, b) => a.t - b.t);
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
        camPrev: { link: 'none', top: null },
      };
      LP.cam = new F.live.FrameView(cfg, st => onCam(LP, st));
      S.live.pods[k] = LP;
      F.feeds.start(cfg, pc.id, {
        onStatus: (state, msg) => onLiveStatus(LP, state, msg),
        onMeta: meta => onLiveMeta(LP, meta),
        onHistory: list => onLiveHistory(LP, list),
        onReading: r => onLiveReading(LP, r),
      }).then(feed => { LP.feed = feed; });
    });
    if (!Object.keys(S.live.pods).length) onLiveStatus(null, 'setup', 'No pod has live: true in js/config.js');
  }

  const liveNow = () => (F.feeds.serverNow() - (S.live && S.live.originMs != null ? S.live.originMs : F.feeds.serverNow())) / 1000;
  const liveT = ms => (ms - S.live.originMs) / 1000;

  function onLiveStatus(LP, state, msg) {
    const L = S.live;
    if (L.conn !== state && L.conn && S.mode === 'live' && (state === 'offline' || (state === 'online' && L.conn === 'offline'))) {
      logSys(state === 'offline' ? 'CAUT' : 'INFO', state === 'offline' ? 'Lost connection to the database' : 'Connection restored', LP && LP.cfg.id);
    }
    L.conn = state;
    L.msg = msg || '';
    S.dirty = true;
  }

  function onLiveMeta(LP, meta) {
    LP.meta = meta || {};
    if (LP.meta.fruit) {
      const name = String(LP.meta.fruit);
      LP.cfg.fruit = name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
    }
    if (LP.meta.frameUrl) LP.cam.show(LP.meta.frameUrl, LP.meta.frameT);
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
    S.evSig = null;
    S.dirty = true;
  }

  function logSys(sev, text, podId) {
    if (!S.live) return;
    S.live.sysEvents.push({ t: liveNow(), pod: podId || 'POD-1', sev, text });
    S.evSig = null;
    S.dirty = true;
  }

  function onCam(LP, c) {
    if (S.mode === 'live') {
      const top = c.preds && c.preds[0] ? c.preds[0].name : null;
      if (c.link !== LP.camPrev.link) {
        if (c.link === 'ok' && LP.camPrev.link === 'lost') logSys('INFO', 'Camera frames resumed', LP.cfg.id);
        if (c.link === 'lost' && LP.camPrev.link === 'ok') logSys('CAUT', 'No new camera frames', LP.cfg.id);
      }
      if (top && top !== LP.camPrev.top) {
        const p = c.preds[0];
        const spoil = R.spoilageClasses.test(p.name) && p.p >= R.spoilageConfidence;
        logSys(spoil ? 'WARN' : 'INFO', 'Camera classifier: ' + p.name + ' ' + (p.p * 100).toFixed(0) + '%', LP.cfg.id);
      }
      LP.camPrev = { link: c.link, top };
    }
    S.dirty = true;
  }

  /* ================= what each pod is doing ================= */
  /** Camera flag for pod k: 'na' without a camera, 'caution' when frames stop, 'warning' on spoilage. */
  function camFlag(k) {
    const LP = S.mode === 'live' && S.live && S.live.pods[k];
    const c = LP && LP.cam.state;
    if (!c || c.link === 'none') return 'na';
    if (c.link === 'lost') return 'caution';
    if (c.link === 'ok' && c.preds && c.preds[0] &&
        R.spoilageClasses.test(c.preds[0].name) && c.preds[0].p >= R.spoilageConfidence) return 'warning';
    return 'off';
  }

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
      const ctx = { cam: camFlag(k) };
      if (S.mode === 'live') ctx.stale = t - P.series.lastT > R.staleFactor * P.series.nominalDt;
      if (ctx.cam !== 'na' || ctx.stale) st = F.rules.applyContext(Object.assign({}, st), ctx);
    }
    return { pc: P.cfg || pc, P, i, st, now: t };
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

  function buildLogs() {
    const box = $('logs');
    S.ch = {
      eth: new F.charts.LogChart(box, { key: 'eth', name: 'ETHYLENE C2H4', unit: 'ppb', digitH: 50, aria: 'Ethylene' }),
      temp: new F.charts.LogChart(box, { key: 'temp', name: 'TEMPERATURE', unit: '°C', digitH: 38, aria: 'Temperature' }),
      rh: new F.charts.LogChart(box, { key: 'rh', name: 'HUMIDITY RH', unit: '%', digitH: 38, aria: 'Humidity' }),
    };
  }

  function buildLamps() {
    const box = $('lamps');
    S.lampEls = {};
    [['c2h4', 'C2H4'], ['trh', 'T/RH'], ['cam', 'CAM'], ['fan', 'FAN']].forEach(([key, label]) => {
      const d = document.createElement('div');
      d.className = 'lampx';
      d.innerHTML = '<span class="lamp" aria-hidden="true"></span><span>' + label + '</span>';
      box.appendChild(d);
      S.lampEls[key] = { lamp: d.firstChild, wrap: d, label };
    });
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

  /** The three live logs. Returns the colours used, for the lamps. */
  function renderLogs(v) {
    const C = S.ch;
    const t = v.now;
    const w = windowOf(v.P, t);
    Object.values(C).forEach(c => c.axis(w.axis[0], w.axis[1], w.axis[2]));

    if (S.test) {
      C.eth.readout('8888', 'green', 'Lamp test'); C.temp.readout('88.8', 'green', 'Lamp test'); C.rh.readout('88.8', 'green', 'Lamp test');
    }
    if (v.offline || !v.P || !v.P.series.length || !v.st) {
      const msg = liveEmptyMsg(v);
      if (!S.test) { C.eth.readout('----', 'off', 'Ethylene, no data'); C.temp.readout('--.-', 'off', 'Temperature, no data'); C.rh.readout('--.-', 'off', 'Humidity, no data'); }
      const word = v.noSensor ? 'NO SENSOR' : 'NO SIGNAL';
      C.eth.text(word, 'MIN -- · MAX --'); C.temp.text('BAND ' + R.tempMinC + ' TO ' + R.tempMaxC, 'MIN -- · MAX --'); C.rh.text('LIMIT ' + R.rhCautionPct, 'MIN -- · MAX --');
      Object.values(C).forEach((c, n) => c.plot({ x: w.x, iEnd: -1, msg: n === 0 ? msg : '' }));
      return { eth: 'off', temp: 'off', rh: 'off' };
    }

    const P = v.P, s = P.series, st = v.st, f = st.flags;
    const iEnd = s.indexAt(t);
    const fans = clipIntervals(P, iEnd, t).on;
    const loadT = s.loadT;
    const common = { t: s.t, iEnd, x: w.x, fans, loadT };

    const ethC = f.DATA === 'warning' ? 'red' : (f.C2H4 === 'caution' || st.delta >= R.ventDeltaPpb) ? 'amber' : 'green';
    const tempC = f.TEMP === 'warning' ? 'red' : f.TEMP === 'caution' ? 'amber' : 'green';
    const rhC = !Number.isFinite(st.rh) ? 'off' : f.RH === 'caution' ? 'amber' : 'green';

    const e = C.eth.plot(Object.assign({ y: s.delta, minSpan: 80, dec: 0, color: ethC === 'off' ? 'green' : ethC, limits: [R.ventDeltaPpb, R.deltaCautionPpb] }, common));
    const tp = C.temp.plot(Object.assign({ y: s.temp, minSpan: 0.6, dec: 1, color: tempC, limits: [R.tempMinC, R.tempMaxC] }, common));
    const rh = C.rh.plot(Object.assign({ y: s.rh, minSpan: 2.5, dec: 1, color: rhC === 'off' ? 'green' : rhC, limits: [R.rhCautionPct] }, common));

    if (!S.test) {
      const d = Math.max(-999, Math.min(9999, Math.round(st.delta)));
      C.eth.readout(padTo(String(d), 4), ethC, 'Ethylene rise ' + d + ' ppb');
      C.temp.readout(padTo(fmt.num(st.temp, 1), 4), tempC, 'Temperature ' + fmt.num(st.temp, 1) + ' C');
      C.rh.readout(Number.isFinite(st.rh) ? padTo(st.rh.toFixed(1), 4) : '--.-', rhC, Number.isFinite(st.rh) ? 'Humidity ' + st.rh.toFixed(1) + ' percent' : 'Humidity, no data');
    }
    const mm = (r, d) => 'MIN ' + fmt.num(r.min, d) + ' · MAX ' + fmt.num(r.max, d);
    C.eth.text(st.loaded ? 'RISE · RATE ' + (Number.isFinite(st.rate30) ? fmt.signed(st.rate30) + ' PPB/H' : '--') : 'BASELINE · NOT LOADED', mm(e, 0));
    C.temp.text('BAND ' + R.tempMinC + ' TO ' + R.tempMaxC, mm(tp, 1));
    C.rh.text('LIMIT ' + R.rhCautionPct, mm(rh, 1));
    return { eth: ethC, temp: tempC, rh: rhC };
  }

  function renderStatus(v, rank) {
    const k = S.sel;
    let s = 'POD ' + pad2(k + 1) + ' · ' + String(v.pc.fruit || '').toUpperCase();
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

  function renderCam() {
    const k = S.sel;
    const LP = S.mode === 'live' && S.live ? S.live.pods[k] : null;
    const c = LP ? LP.cam.state : null;
    const hasPhoto = !!(c && c.photo) && !S.test;
    const s = !c || c.link === 'none' ? 'off' : c.link === 'lost' ? 'stale' : 'live';
    setText($('camName'), 'CAM ' + pad2(k + 1));
    setAttr($('camLink'), 'data-s', S.test ? 'live' : s);
    setText($('camLinkTx'), S.test ? 'LIVE' : s === 'live' ? 'LIVE' : s === 'stale' ? 'STALE' : 'OFF');
    setAttr($('camLamp'), 'data-c', S.test || s === 'live' ? 'green' : s === 'stale' ? 'amber' : '');
    setAttr($('cam'), 'data-s', s);

    let img = $('camImg');
    if (hasPhoto && !img) {
      // created only once a real frame exists, so there is never an empty image box
      img = document.createElement('img');
      img.id = 'camImg';
      $('camImgBox').appendChild(img);
    }
    if (img) {
      img.hidden = !hasPhoto;
      if (hasPhoto && img.src !== c.photo) {
        img.src = c.photo;
        img.alt = 'Newest camera frame from ' + cfg.pods[k].id + ', taken ' + fmt.local(c.frameMs);
      }
    }
    let empty = '';
    if (!hasPhoto && !S.test) {
      empty = S.mode !== 'live' ? 'SIM · NO CAMERA FEED. SET SOURCE TO LIVE'
        : !LP ? 'NO CAMERA ON THIS POD'
        : 'NO FRAMES YET. START THE BRIDGE WITH THE CAMERA IP (SEE SETUP.MD)';
    }
    setText($('camEmpty'), empty);

    let tl = '', tr = '', bl = '', br = '', brC = '';
    if (hasPhoto) {
      const top = c.preds && c.preds[0];
      const age = Math.max(0, (Date.now() - c.frameMs) / 1000);
      tl = 'GMT ' + fmt.gmt(c.frameMs);
      tr = top ? top.name.toUpperCase() + ' ' + Math.round(top.p * 100) + '%' : '';
      bl = c.w + '×' + c.h;
      br = s === 'stale' ? 'NO NEW FRAMES · ' + fmt.dur(age).toUpperCase() : 'FRAME ' + fmt.dur(age).toUpperCase() + ' AGO';
      brC = s === 'stale' ? 'var(--amber)' : '';
    } else if (S.mode === 'replay') {
      tl = 'GMT ' + fmt.gmt(S.runStartMs + S.simT * 1000);
      br = 'SIM FRAME'; brC = 'var(--red)';
    }
    setText($('camTl'), tl); setText($('camTr'), tr); setText($('camBl'), bl); setText($('camBr'), br);
    if ($('camBr').style.color !== brC) $('camBr').style.color = brC;
    return S.test ? 'green' : s === 'live' ? 'green' : s === 'stale' ? 'amber' : '';
  }

  function renderLamps(v, cols, camC) {
    const L = S.lampEls;
    const worst = (a, b) => (a === 'red' || b === 'red' ? 'red' : a === 'amber' || b === 'amber' ? 'amber' : a === 'green' || b === 'green' ? 'green' : '');
    let c2h4 = cols.eth === 'off' ? '' : cols.eth;
    let trh = worst(cols.temp === 'off' ? '' : cols.temp, cols.rh === 'off' ? '' : cols.rh);
    const vs = ventState(v);
    let fan = vs === 'FAN ON' ? 'blue' : vs === 'VENT NEEDED' ? 'amber' : '';
    let cam = camC;
    if (S.test) { c2h4 = trh = cam = 'green'; fan = 'blue'; }
    setAttr(L.c2h4.lamp, 'data-c', c2h4);
    setAttr(L.trh.lamp, 'data-c', trh);
    setAttr(L.cam.lamp, 'data-c', cam);
    setAttr(L.fan.lamp, 'data-c', fan);
    const word = c => (c === 'green' ? 'normal' : c === 'amber' ? 'caution' : c === 'red' ? 'warning' : c === 'blue' ? 'on' : 'off');
    setAttr(L.c2h4.wrap, 'aria-label', 'Ethylene lamp ' + word(c2h4));
    setAttr(L.trh.wrap, 'aria-label', 'Temperature and humidity lamp ' + word(trh));
    setAttr(L.cam.wrap, 'aria-label', 'Camera lamp ' + word(cam));
    setAttr(L.fan.wrap, 'aria-label', 'Fan lamp ' + (fan === 'amber' ? 'vent needed' : word(fan)));
  }

  function renderPodKeys(views, rank) {
    const lampOf = { wait: '', soon: 'dim', ready: 'green', now: 'amber', spoiled: 'red' };
    views.forEach((v, k) => {
      const b = S.podEls[k];
      const stage = stageOf(v);
      setAttr(b, 'aria-selected', String(k === S.sel));
      setAttr(b.firstChild, 'data-c', S.test ? 'green' : (stage ? lampOf[stage] : ''));
      const word = v.noSensor ? 'No sensor' : v.offline ? 'No signal' : !v.st ? 'No data' : !v.st.loaded ? 'Empty'
        : stage === 'spoiled' ? 'Check' : cfg.eat.stages[v.st.stage].word;
      const label = 'POD ' + pad2(k + 1) + ', ' + v.pc.fruit + ': ' + word + (rank[k] ? ', eat ' + ordinal(rank[k]).toLowerCase() : '');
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
    return [].concat.apply(S.live.sysEvents, Object.values(S.live.pods).map(LP => LP.events)).sort((a, b) => a.t - b.t);
  }

  function renderEvents(all) {
    const id = cfg.pods[S.sel].id;
    const list = all.filter(e => e.pod === id);
    const sig = S.mode + ':' + id + ':' + list.length + ':' + S.runStartMs;
    setText($('evPod'), 'POD ' + pad2(S.sel + 1));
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
    if (S.mode === 'live' && S.live) {
      Object.values(S.live.pods).forEach(LP => {
        if (camFlag(LP.k) === 'warning' && LP.cam.state.frameMs > S.ackWall) lit = 'warning';
      });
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
        LP.cam.check(Date.now());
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
    const cols = renderLogs(v);
    const camC = renderCam();
    renderLamps(v, cols, camC);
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
  buildLogs();
  buildLamps();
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
