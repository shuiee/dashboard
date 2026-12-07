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

- **Status line**: the pod (never what is inside it, and never when to eat it), plus *Fan on* or *Vent needed* when it applies. The GMT clock is the time of the readings shown.

Below it, five blocks:

| | | |
|---|---|---|
| **Condition**: the pod's amber and red reasons in a few words, worst first (the full sentence on hover), then the **events** log (what changed, newest first) | **Lamps**: one for each measure (TEMP, RH, C2H4) plus FAN, lit pale grey (in range), orange (amber) or brick red (red). Below them the **ethylene** readout, a 1 minute average: in LIVE it is the DGS2's own reading in ppb (what the bridge prints, never below 0); in SIM it is ethylene above baseline | **Temperature** (-5 to 35 °C) and **humidity** (0 to 100%) bar gauges with the green range as a light stripe and limit ticks, a 7-segment value, a status square under the bar, chilling time once it starts, and a note above 95% RH |
| **Ethylene graph** (spans two columns): in LIVE the DGS2 reading in ppb, in SIM the reading above baseline, over the last 10 min, 1 h or all. In LIVE the fan lines and noise band appear once the load is marked, drawn at the pod's clean-air reading plus each threshold, with dashed *fan on* and *fan off* lines, a shaded *within sensor noise* band, fan runs lightly shaded and the load marked. In SIM the replay controls sit under it | | **VESPER**: a 3D wireframe of the pod, turning over a projector disc |

The 3D pod shows its state, not just its shape: particles inside are ethylene above baseline (more particles, more gas), the fan on the lid spins while it runs (an empty dashed mount on pods without a fan), and callouts give the pod, the gas reading and the fan state. It stands still when the system asks for reduced motion.

**On the bezel**

- **POD 01 to 04**: each key's lamp is that pod's overall condition (pale grey, orange or brick red), so every pod reads at a glance.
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
4. **Readiness** (worked out, not shown on the panel). A pod steps from *Wait* to *Soon* to *Ready* to *Eat now* when its ripening rate (60 / 150 / 250 ppb/h) or its rise (150 / 400 / 700 ppb) passes a step, whichever is higher. Ripening only goes one way, so a pod never steps back during a load. These steps are placeholders until we calibrate them against daily peel scores.
5. **Fan**: switched from the bridge window (`on` / `off`, sent to the UNO with `--fan-port`, see SETUP.md); every reading carries the fan state and the dashboard shows it. The dashboard itself never switches it; the simulated pods follow the same thresholds, and a pod without a fan shows *Vent needed* instead.

## Condition limits

Every limit is in [`js/thresholds.js`](js/thresholds.js); no UI code holds one. Each pod gets a status per measure, and the pod's status is the worst of the three:

| | GREEN | AMBER | RED |
|---|---|---|---|
| Temperature | 18 to 27 °C (NASA cabin limits) | 13 to 18 or 27 to 30 °C, and 10 to 13 °C while chilling time builds | above 30 °C for 10 min (est.); below 10 °C; 2 h total below 13 °C (est.); below 0 °C at once |
| Humidity | 30 to 50% (EPA ideal indoor range) | 25 to 30 or 50 to 60% | below 25% for 10 min (est.); above 60% for 1 h (EPA: keep below 60%) |
| Ethylene, 1 min average above the pod baseline | up to 50 ppb | above 50 ppb | above 100 ppb for 10 min (est.) |

- **AMBER is calm**: a colour change and a log entry, no master caution. At an ordinary 22 °C room the pod sits on amber most of the time, as expected. **RED** lights the measure's lamp and its reason's swatch brick red and lights master warning.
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
- **Colour** comes from the brand palette: charcoal #404040 (bezel), grey #9FA09F (labels), orange #E8832A, brick red #C34232 and deep red #990E0F. Readings are off-white; status colour sits only on lamps, swatches and status words. **Pale grey** = in band (GREEN). **Orange** = out of band or act soon (AMBER), and simulated data (the SIM marks). **Brick red** = fault or damage likely (RED); the lit master warning is deep red. Orange is also the brand accent: the 3D pod and the ethylene trace.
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
js/thresholds.js  every condition limit (temperature, RH, ethylene, fan lines)
js/status.js      condition status per pod: sustain timers, chilling time, debounce, reasons
js/feeds.js       live readings from Supabase (and the practice feed)
js/model.js       Series (temperature correction, rates) and the rule set
js/data.js        Experiment 3 reconstruction, simulated pods, CSV import
js/charts.js      7-segment readout, ethylene trace and bar gauges (SVG)
js/pod.js         the 3D pod (canvas)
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
