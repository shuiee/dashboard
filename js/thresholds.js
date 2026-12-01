/*
 * thresholds.js
 * Every condition limit the dashboard uses. Tune values here; no UI code holds a limit.
 *
 * Loaded as a plain script (the site has no build step), so the objects hang off FFOE
 * instead of being exported. The shape is the same as the spec:
 *   FFOE.LIMITS            = LIMITS
 *   FFOE.POD_BASELINE_PPB  = POD_BASELINE_PPB
 *
 * Status levels: GREEN ideal, AMBER ageing faster than ideal (calm, colour only),
 * RED damage likely (banner). A pod's status is the worst of its four measures.
 */
window.FFOE = window.FFOE || {};

FFOE.LIMITS = {
  temp: {                       // °C
    green: [13, 20],
    amber: [[10, 13], [20, 25]],
    redBelow: 10,               // chilling risk for many fruits (below 10) vs sensitive fruit (10 to 13)
    chillBelow: 13,             // chilling time builds up whenever the pod is below this
    chillRedAfterH: 2,          // RED once chilling time reaches 2 h, cumulative (est.)
    freezeBelow: 0,             // RED immediately
    redAbove: 25,
    redAboveSustainMin: 10      // RED after 10 min sustained above 25
  },
  rh: {                         // %
    green: [85, 95],
    amber: [[80, 85], [95, 98]],
    redBelow: 80,
    redBelowSustainMin: 10,     // RED after 10 min sustained below 80 (est.)
    redAbove: 98,
    redAboveSustainMin: 60,     // RED after 1 h sustained above 98 (est.), condensation likely
    sensorNoteAbove: 95         // DGS2 RH sensor near its rated limit above this
  },
  dewPointMargin: {             // °C, temp minus dew point
    amberBelow: 2,              // est.
    redBelow: 1
  },
  ethylene: {                   // ppb ABOVE the pod's baseline
    amberAbove: 50,
    redAbove: 100,
    redSustainMin: 10,          // RED only if above 100 for 10 min (est.)
    fanOn: 100,                 // firmware fan thresholds, drawn on the chart
    fanOff: 50,
    noiseFloor: 20,             // DGS2 noise at 60 sample average
    noiseBand: 60,              // chart band "within sensor noise", baseline to baseline + 60
    averageS: 60                // status uses a 1 minute rolling average
  },
  debounceMin: 10               // a new status must hold 10 min before it shows (est.)
};

/*
 * Ethylene baseline per pod, raw DGS2 ppb in clean air. Set after a clean run.
 * null = use the baseline measured in the 2 minutes before the load mark (temperature corrected).
 * Pod IDs match the database (pods.id, readings.pod).
 */
FFOE.POD_BASELINE_PPB = { 'POD-1': null, 'POD-2': null, 'POD-3': null, 'POD-4': null };

/* Which limits are estimates (documented in the README; not tagged on the panel). */
FFOE.LIMITS_EST = [
  'temp.chillRedAfterH', 'rh.redBelowSustainMin', 'rh.redAboveSustainMin',
  'dewPointMargin.amberBelow', 'ethylene.redSustainMin', 'debounceMin'
];

FFOE.LIMITS_SOURCE = 'Limits from UC Davis Postharvest Center, FAO storage tables and our own estimates.';
