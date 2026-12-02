/*
 * status.js
 * Condition status for one pod: temperature, RH, dew point and ethylene, each GREEN, AMBER
 * or RED from the limits in thresholds.js, and the pod's status = the worst of the four.
 *
 * Walks the pod's readings in time order, so it knows how long each condition has lasted:
 *   - sustain timers: RED above 25 °C, above 98 % RH, below 80 % RH and above 100 ppb only
 *     once the condition has lasted its time span; below 0 °C is RED at once
 *   - chilling time: cumulative time below 13 °C, never reset; RED once it reaches 2 h
 *   - debounce: any other change of status must hold 10 min before it shows
 * Ethylene uses a 1 minute rolling average of (reading minus baseline).
 */
(function () {
  'use strict';
  const F = window.FFOE;
  const GREEN = 0, AMBER = 1, RED = 2, NONE = -1;
  const MEASURES = ['temp', 'rh', 'dew', 'eth'];
  const NAMES = { temp: 'Temperature', rh: 'Humidity', dew: 'Dew point', eth: 'Ethylene' };
  const WORD = { [GREEN]: 'GREEN', [AMBER]: 'AMBER', [RED]: 'RED', [NONE]: 'NO DATA' };
  const COLOR = { [GREEN]: 'green', [AMBER]: 'amber', [RED]: 'red', [NONE]: 'off' };

  /** Magnus formula, T in °C and RH in %. */
  function dewPoint(T, RH) {
    const a = 17.62, b = 243.12;
    const g = Math.log(RH / 100) + (a * T) / (b + T);
    return (b * g) / (a - g);
  }

  /** "1 h 20 min", "12 min", "under 1 min" */
  function dur(s) {
    if (!(s >= 60)) return 'under 1 min';
    const m = Math.floor(s / 60);
    return m >= 60 ? Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '') : m + ' min';
  }

  class Conditions {
    /** series: F.Series; podId: 'POD-1'; chillBeforeS: chilling time from readings older than the series */
    constructor(series, podId, chillBeforeS) {
      this.s = series;
      this.podId = podId;
      this.chillBefore = chillBeforeS || 0;
      this.reset();
    }

    sig() { const b = this.s.base; return b ? b.t0 + ':' + b.t1 + ':' + b.raw : 'none'; }

    reset() {
      this.n = 0;
      this.base = this.sig();
      this.out = [];
      this.events = [];
      this.chillS = this.chillBefore;
      this.since = { hot: null, wet: null, dry: null, eth: null };
      this.shown = {}; this.cand = {};
      this.win = { j: 0, sum: 0, cnt: 0 };
    }

    setChillBefore(s) { this.chillBefore = s || 0; this.reset(); }

    /** Ethylene above baseline at index i: the configured pod baseline, or the load-mark baseline. */
    ethAt(i) {
      const B = F.POD_BASELINE_PPB[this.podId];
      return typeof B === 'number' ? this.s.raw[i] - B : this.s.delta[i];
    }

    /** Brings the results up to date with the series; recomputes if the baseline moved. */
    update() {
      if (this.sig() !== this.base) this.reset();
      for (let i = this.n; i < this.s.length; i++) this.step(i);
      this.n = this.s.length;
      return this;
    }

    at(i) { return i >= 0 && i < this.out.length ? this.out[i] : null; }

    step(i) {
      const L = F.LIMITS, s = this.s, t = s.t[i];
      const gap = 5 * (s.nominalDt || 5);
      const dt = i > 0 ? Math.min(t - s.t[i - 1], gap) : 0;
      const T = s.temp[i], H = s.rh[i];

      // 1 minute rolling average of ethylene above baseline
      const w = this.win, e = this.ethAt(i);
      if (Number.isFinite(e)) { w.sum += e; w.cnt++; }
      while (w.j < i && s.t[w.j] < t - L.ethylene.averageS) {
        const old = this.ethAt(w.j);
        if (Number.isFinite(old)) { w.sum -= old; w.cnt--; }
        w.j++;
      }
      const hasBase = typeof F.POD_BASELINE_PPB[this.podId] === 'number' || !!s.base;
      const E = w.cnt > 0 && hasBase ? w.sum / w.cnt : NaN;

      // chilling time, cumulative and never reset
      if (Number.isFinite(T) && T < L.temp.chillBelow) this.chillS += dt;
      const run = (key, on) => { if (on) { if (this.since[key] == null) this.since[key] = t - dt; } else this.since[key] = null; return on ? t - this.since[key] : 0; };
      const hotFor = run('hot', T > L.temp.redAbove);
      const wetFor = run('wet', H > L.rh.redAbove);
      const dryFor = run('dry', H < L.rh.redBelow);
      const ethFor = run('eth', E > L.ethylene.redAbove);

      const dp = Number.isFinite(T) && Number.isFinite(H) && H > 0 ? dewPoint(T, H) : NaN;
      const margin = T - dp;

      const raw = {
        temp: this.rawTemp(T, hotFor),
        rh: this.rawRh(H, wetFor, dryFor),
        dew: this.rawDew(dp, margin),
        eth: this.rawEth(E, ethFor),
      };

      const m = {}, changed = [];
      for (const k of MEASURES) {
        const prev = this.shown[k];
        m[k] = this.debounce(k, raw[k], t);
        if (prev && prev.s !== NONE && m[k].s !== NONE && prev.s !== m[k].s) changed.push(k);
      }
      const overall = Math.max.apply(null, MEASURES.map(k => m[k].s));
      const row = { t, T, H, dp, margin, E, chillS: this.chillS, m, overall, sensorNote: H > L.rh.sensorNoteAbove };
      this.out.push(row);
      // the log records each change of status, with its reason at that moment
      for (const k of changed) {
        const st = m[k].s;
        this.events.push({
          t, pod: this.podId, cond: k, s: st,
          sev: st === RED ? 'WARN' : 'INFO', // AMBER is calm: logged, no master caution
          text: st === GREEN ? NAMES[k] + ' back to green' : short(k, row),
          detail: st === GREEN ? '' : reason(k, row),
        });
      }
    }

    rawTemp(T, hotFor) {
      const L = F.LIMITS.temp;
      if (!Number.isFinite(T)) return { s: NONE };
      if (T < L.freezeBelow) return { s: RED, key: 'freeze', now: true };
      if (T < L.chillBelow) return { s: this.chillS >= L.chillRedAfterH * 3600 ? RED : AMBER, key: 'chill', now: this.chillS >= L.chillRedAfterH * 3600 };
      if (T > L.redAbove) return hotFor >= L.redAboveSustainMin * 60 ? { s: RED, key: 'hot', now: true, d: hotFor } : { s: AMBER, key: 'hotSoon', d: hotFor };
      if (T > L.green[1]) return { s: AMBER, key: 'warm' };
      return { s: GREEN };
    }

    rawRh(H, wetFor, dryFor) {
      const L = F.LIMITS.rh;
      if (!Number.isFinite(H)) return { s: NONE };
      if (H > L.redAbove) return wetFor >= L.redAboveSustainMin * 60 ? { s: RED, key: 'wet', now: true, d: wetFor } : { s: AMBER, key: 'wetSoon', d: wetFor };
      if (H < L.redBelow) return dryFor >= L.redBelowSustainMin * 60 ? { s: RED, key: 'dry', now: true, d: dryFor } : { s: AMBER, key: 'drySoon', d: dryFor };
      if (H > L.green[1]) return { s: AMBER, key: 'humid' };
      if (H < L.green[0]) return { s: AMBER, key: 'dryish' };
      return { s: GREEN };
    }

    rawDew(dp, margin) {
      const L = F.LIMITS.dewPointMargin;
      if (!Number.isFinite(margin)) return { s: NONE };
      if (margin < L.redBelow) return { s: RED, key: 'dewRed' };
      if (margin < L.amberBelow) return { s: AMBER, key: 'dewAmber' };
      return { s: GREEN };
    }

    rawEth(E, ethFor) {
      const L = F.LIMITS.ethylene;
      if (!Number.isFinite(E)) return { s: NONE };
      if (E > L.redAbove) return ethFor >= L.redSustainMin * 60 ? { s: RED, key: 'ethRed', now: true, d: ethFor } : { s: AMBER, key: 'ethSoon', d: ethFor };
      if (E > L.amberAbove) return { s: AMBER, key: 'ethAmber' };
      return { s: GREEN };
    }

    /*
     * What shows: a change waits debounceMin unless it is immediate (below 0 °C) or a RED whose
     * own sustain timer or chilling counter has already run. The first reading shows at once.
     */
    debounce(k, r, t) {
      const shown = this.shown[k], cand = this.cand[k];
      const hold = F.LIMITS.debounceMin * 60;
      let next = shown;
      if (!shown || r.s === NONE || shown.s === NONE || r.now) next = r;
      else if (r.s === shown.s) { next = r; this.cand[k] = null; }
      else if (cand && cand.s === r.s) { if (t - cand.since >= hold) { next = r; this.cand[k] = null; } }
      else this.cand[k] = { s: r.s, since: t };
      this.shown[k] = next;
      return next;
    }
  }

  /** Plain-words reason for one measure in a result row (rows from Conditions.out). */
  function reason(k, row) {
    const L = F.LIMITS, r = row.m[k], f1 = v => v.toFixed(1), T = row.T, H = row.H;
    const red = r.s === RED;
    switch (r.key) {
      case 'freeze': return f1(T) + ' °C: below ' + L.temp.freezeBelow + ' °C, freezing damage';
      case 'chill': return f1(T) + ' °C: below ' + L.temp.chillBelow + ' °C, chilling risk for ' + (T < L.temp.redBelow ? 'many fruits' : 'sensitive fruit') +
        ' (' + dur(row.chillS) + ' so far' + (red ? ', over the ' + L.temp.chillRedAfterH + ' h limit' : '') + ')';
      case 'hot': return f1(T) + ' °C: above ' + L.temp.redAbove + ' °C for ' + dur(r.d) + ', heat damage likely';
      case 'hotSoon': return f1(T) + ' °C: above ' + L.temp.redAbove + ' °C for ' + dur(r.d) + ', RED after ' + L.temp.redAboveSustainMin + ' min';
      case 'warm': return f1(T) + ' °C: above ' + L.temp.green[1] + ' °C, ageing faster than ideal';
      case 'wet': return Math.round(H) + '% RH: above ' + L.rh.redAbove + '% for ' + dur(r.d) + ', condensation and mould likely';
      case 'wetSoon': return Math.round(H) + '% RH: above ' + L.rh.redAbove + '% for ' + dur(r.d) + ', RED after 1 h';
      case 'humid': return Math.round(H) + '% RH: very humid, mould risk';
      case 'dry': return Math.round(H) + '% RH: below ' + L.rh.redBelow + '% for ' + dur(r.d) + ', fruit losing water';
      case 'drySoon': return Math.round(H) + '% RH: below ' + L.rh.redBelow + '% for ' + dur(r.d) + ', RED after ' + L.rh.redBelowSustainMin + ' min';
      case 'dryish': return Math.round(H) + '% RH: below ' + L.rh.green[0] + '%, fruit drying out slowly';
      case 'dewRed': return 'Dew point ' + f1(row.dp) + ' °C, margin ' + f1(row.margin) + ' °C: condensation likely';
      case 'dewAmber': return 'Dew point ' + f1(row.dp) + ' °C, margin ' + f1(row.margin) + ' °C: close to condensation';
      case 'ethRed': return 'Ethylene ' + Math.round(row.E) + ' ppb above baseline for ' + dur(r.d) + ': absorber may be used up or pod not sealed';
      case 'ethSoon': return 'Ethylene ' + Math.round(row.E) + ' ppb above baseline for ' + dur(r.d) + ', RED after ' + L.ethylene.redSustainMin + ' min';
      case 'ethAmber': return 'Ethylene ' + Math.round(row.E) + ' ppb above baseline: ripening gas building up';
      default: return '';
    }
  }

  /** The same reason in a few words, for the panel. The full sentence goes on hover. */
  function short(k, row) {
    const L = F.LIMITS, r = row.m[k];
    const forD = r.d ? ' for ' + dur(r.d) : '';
    switch (r.key) {
      case 'freeze': return 'Below ' + L.temp.freezeBelow + ' °C';
      case 'chill': return 'Below ' + L.temp.chillBelow + ' °C, ' + dur(row.chillS) + ' total';
      case 'hot': case 'hotSoon': return 'Above ' + L.temp.redAbove + ' °C' + forD;
      case 'warm': return 'Above ' + L.temp.green[1] + ' °C';
      case 'wet': case 'wetSoon': return 'Above ' + L.rh.redAbove + '% RH' + forD;
      case 'humid': return 'Above ' + L.rh.green[1] + '% RH';
      case 'dry': case 'drySoon': return 'Below ' + L.rh.redBelow + '% RH' + forD;
      case 'dryish': return 'Below ' + L.rh.green[0] + '% RH';
      case 'dewRed': case 'dewAmber': return 'Dew margin ' + row.margin.toFixed(1) + ' °C';
      case 'ethRed': case 'ethSoon': case 'ethAmber': return 'Ethylene +' + Math.round(row.E) + ' ppb' + forD;
      default: return '';
    }
  }

  /** Amber and red reasons for a row, worst first: short text, full sentence as detail. */
  function reasons(row) {
    if (!row) return [];
    return MEASURES.filter(k => row.m[k].s >= AMBER)
      .sort((a, b) => row.m[b].s - row.m[a].s)
      .map(k => ({ k, s: row.m[k].s, text: short(k, row), detail: reason(k, row) }));
  }

  F.status = { Conditions, reasons, reason, short, dewPoint, dur, MEASURES, NAMES, WORD, COLOR, GREEN, AMBER, RED, NONE };
})();
