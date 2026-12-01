# VESPER

Live panel for **VESPER**: modular sealed pods, one fruit each, that sense the ethylene the fruit gives off and run a small fan to flush the gas before ripening spreads.

**Open it:** <https://shuiee.github.io/dashboard/>, or double-click `index.html`. No build step and no install.

## Live data

```
DGS2  --USB-->  sensor laptop: bridge/dgs2_bridge.py  -->  Supabase  -->  this dashboard, on any device
```

- The **bridge** reads the DGS2 once a second (carriage return only, never a settings command), keeps every reading in `logs/`, and sends a 5-second average to Supabase. It holds readings while offline and sends them when the connection returns.
- The **dashboard** loads the last 12 hours and updates as each reading arrives. The plate at the top right says what you are looking at: **LIVE**, **STALE** (no reading for 25 s), **NO SIGNAL**, **OFFLINE**, **NOT SET UP**, or **SIM**.
- **Mark the load** on the sensor laptop: type `l` and Enter in the bridge window when the produce goes in. Every viewer gets the same baseline (the two minutes before).
- Pods with `live: true` in `js/config.js` get a feed; the others show *No sensor*.

First-time setup (Supabase project, sensor account, tables and access rules, sensor laptop): **[SETUP.md](SETUP.md)**.

The **SIM** source key replays Experiment 3 (rebuilt from the write-up) and three simulated pods, for when the sensor is not running. `?feed=practice` shows live mode with a made-up banana on your own computer.

## The panel

One screen, laid out like a flight locker display: a dark bezel with an arched screen, labels printed on the bezel, and hardware controls along the bottom. It shows one pod at a time.

**On the screen**

- **Status line**: the pod (never what is inside it), its readiness word (*Wait*, *Soon*, *Ready*, *Eat now*), *Fan on* or *Vent needed* when it applies, and its place in the eat order. The GMT clock is the time of the readings shown.

Below it, five blocks:

| | | |
|---|---|---|
| **Condition**: the pod's amber and red reasons, worst first, then the **events** log (what changed, newest first) | **Status bar**: the pod's overall status (GREEN ideal, AMBER ageing faster than ideal, RED damage likely as a red banner) and a lamp for each measure (TEMP, RH, DEW, C2H4) plus FAN. Below it the **DGS2 ethylene equivalent**: a 7-segment readout of the 1 minute average above baseline, with its status and limits | **Temperature** and **humidity** bar gauges with the green range as a light stripe, a 7-segment value, the status, chilling time, dew point and margin, and the sensor note above 95% RH. Under them, every limit in use (est. tags on estimates) and where the limits come from |
| **Ethylene graph** (spans two columns): the reading above baseline over the last 10 min, 1 h or all, with dashed *fan on* and *fan off* lines, a shaded *within sensor noise* band, fan runs shaded blue and the load marked. In SIM the replay controls sit under it | | **Hologram** of the VESPER pod, turning over a projector disc |

The hologram shows the pod's state, not just its shape: particles inside are ethylene above baseline (more particles, more gas, coloured by its status), the fan on the lid spins while it runs (an empty dashed mount on pods without a fan), and callouts give the pod, the gas reading and the fan state. It stands still when the system asks for reduced motion.

**On the bezel**

- **POD 01 to 04**: each key has a lamp for its readiness (amber = eat now, green = ready, dim = soon, red = spoilage seen), so the eat order reads at a glance from any pod.
- **SOURCE**: LIVE or SIM.
- **DISPLAY** rocker: switches the screen off and on.
- **ANNUNCIATOR**: *Master caution* lights for any new caution or warning and flashes until pressed; *Lamp test* lights every lamp and segment for a moment (it also runs at power-up).

The panel is drawn at 1376 x 800 and scaled to fill the window, so it is always one screen on a laptop or projector. Phones get the same parts stacked in one scrolling column.

Keyboard: `1` to `4` select a pod, `Space` runs or holds the replay, arrow keys jump 5 minutes, `M` marks the moment produce went in (SIM only; in live mode the bridge marks it).

## Demo data (please read before presenting)

- **POD-1 Banana** replays Experiment 3, phase D (one spotted banana, 167 g, closed bowl, four hours). It is **reconstructed from the values published in our experiment write-up** (baseline -146.7 ppb, rise of about 297 / 545 / 711 / 814 ppb at 1 / 2 / 3 / 4 h, the 1.7 &deg;C temperature swing, the humidity jump at 7:46:34 PM), not from the raw CSV. Drag the real CSV onto the console to replace it.
- **POD-2 Apple, POD-3 Tomato, POD-4 Avocado are simulated.** They run the same fan rules the console shows, so their fan runs are what our logic would do, not measurements.
- Condition limits are in `js/thresholds.js`; values marked est. there are our estimates. The readiness steps marked `PLACEHOLDER` in `js/config.js` are assumptions too.
- The battery figure is the pinup estimate (about 13 mA with the fan, roughly six days on 2500 mAh). It has not been measured.

## The rules (no machine learning on this side)

Every decision has a reason the console can print.

1. **Temperature correction first.** `corrected = reading - 120 ppb/&deg;C x (T - T at baseline)`. The slope is `sensor.tempSlopePpbPerC`.
2. **Rise** = corrected reading minus the baseline (the mean of the readings just before the produce went in).
3. **Ripening rate** = how fast the rise grows over 30 minutes, in ppb/h. Fan runs and the 3 minutes after them are left out, because venting dilutes the gas and would look like the fruit got less ripe.
4. **Readiness.** A pod steps from *Wait* to *Soon* to *Ready* to *Eat now* when its ripening rate (60 / 150 / 250 ppb/h) or its rise (150 / 400 / 700 ppb) passes a step, whichever is higher. Ripening only goes one way, so a pod never steps back during a load. These steps are placeholders until we calibrate them against daily peel scores.
5. **Eat order** = most ripe stage first, then fastest ripening.
6. **Fan**: the pod firmware runs it, on at baseline + 100 ppb and off at baseline + 50 ppb. The dashboard only shows it; the simulated pods follow the same thresholds, and a pod without a fan shows *Vent needed* instead.

## Condition limits

Every limit is in [`js/thresholds.js`](js/thresholds.js); no UI code holds one. Each pod gets a status per measure, and the pod's status is the worst of the four:

| | GREEN | AMBER | RED |
|---|---|---|---|
| Temperature | 13 to 20 °C | 10 to 13 or 20 to 25 °C | above 25 °C for 10 min; 2 h total below 13 °C (est.); below 0 °C at once |
| Humidity | 85 to 95% | 80 to 85 or 95 to 98% | below 80% for 10 min (est.); above 98% for 1 h (est.) |
| Dew point margin (temperature minus dew point, Magnus formula) | 2 °C or more | under 2 °C (est.) | under 1 °C |
| Ethylene, 1 min average above the pod baseline | up to 50 ppb | above 50 ppb | above 100 ppb for 10 min (est.) |

- **AMBER is calm**: a colour change and a log entry, no master caution. At an ordinary 22 °C room the pod sits on amber most of the time, as expected. **RED** turns the status bar into a red banner and lights master warning.
- Every amber or red shows its reason in plain words, for example *11.2 °C: below 13 °C, chilling risk for sensitive fruit (1 h 20 min so far)*.
- A new status must hold 10 min (est.) before it shows, except below 0 °C, and a RED whose own time span (or the 2 h of chilling) has already run.
- **Chilling time** adds up whenever the pod is below 13 °C and never resets. In live mode it includes stored readings older than the 12 hours on screen.
- **Baseline**: `POD_BASELINE_PPB` holds each pod's clean-air DGS2 reading. While a pod's value is `null`, the dashboard uses the baseline measured in the 2 minutes before the load mark, temperature corrected (the DGS2 reads about -150 ppb in clean air, so 0 would be wrong).
- The value is labelled **DGS2 ethylene equivalent**: ripening fruit gives off ethanol, which the sensor partly reads as ethylene.
- Limits from UC Davis Postharvest Center, FAO storage tables and our own estimates.

## Display language

From the VESPER design, with NASA caution and warning practice:

- **One typeface**, Share Tech Mono, in a few sizes, with wide letter spacing on labels.
- **7-segment readouts** keep their unlit segments faintly visible, so digits never jump.
- **Green** = in band. **Amber** = out of band or act soon. **Red** = fault, spoilage seen, or simulated data (the SIM marks). **Blue** = the fan.
- **Lamps glow only when lit.** An unlit lamp is a dark outline.
- **Colour is never the only cue**: every state also carries a word, and lamps and readouts have screen reader labels.
- **Staleness is a caution**: in live mode, a sensor that stops reporting turns amber and lights master caution.

## Logged data

**Logged CSV.** In SIM, drop a CSV from the bridge's `logs/` (or the old logging script) onto the page. Recognised headers: a time column (`time`, `timestamp`, `iso`, `epoch`, `elapsed`), `ppb` or `ethylene`, `temp`, and optionally `rh` or `humidity`, and `fan`. Scrub to the moment the produce went in and press `M`.

## Files

```
index.html        the panel
css/console.css   display tokens, layout, phone layout
js/config.js      the pods, the Supabase URL and key, readiness steps, replay settings
js/thresholds.js  every condition limit (temperature, RH, dew point, ethylene, fan lines)
js/status.js      condition status per pod: sustain timers, chilling time, debounce, reasons
js/feeds.js       live readings from Supabase (and the practice feed)
js/model.js       Series (temperature correction, rates) and the rule set
js/data.js        Experiment 3 reconstruction, simulated pods, CSV import
js/charts.js      7-segment readout, ethylene trace and bar gauges (SVG)
js/pod.js         the pod hologram (canvas)
bridge/           dgs2_bridge.py (sensor laptop to Supabase) and .env.example
supabase/         schema.sql (tables; public read, sensor-only write)
js/app.js         wiring, replay clock, rendering
```

## Credits

Design: the VESPER Mission Dashboard mock-up. Typeface: [Share Tech Mono](https://fonts.google.com/specimen/Share+Tech+Mono), Open Font License.

## Open items

- Replace the Experiment 3 reconstruction with the raw CSV in the repo.
- Add a CO2 channel when the SCD41 arrives (the ML summary calls CO2 our most reliable early signal).
- Add a cabin reference sensor so the alcohol in ISS air (about 1 to 6 ppm) can be subtracted.
- Days-left estimate (model 4, stretch goal).
- Cartridge state once the permanganate cartridge is built.
