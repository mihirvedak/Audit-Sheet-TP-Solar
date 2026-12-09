# IOsense Integration — API / Tag Mapping

Tracks the IOsense device/sensor configuration behind each dashboard card and
the fetch method used.

## Fetch-method rule
- **Consumption** metrics (energy, SEC, HVAC, CDA, etc.) → **`getAutoSampled`**.
  Applied throughout the dashboard for any `metric: "consumption"` card.
- Production normalisers (`*_PRODUCTION_A1`) are used as the divisor for SEC-type
  cards: `value = Σ(consumption sensors) / production`.

## Live Data cards — latest data point (not windowed)
- Endpoint: `PUT /account/deviceData/getLastDPsofDevicesAndSensorProcessed`
  body `{ devices: [{ devID, sensor }] }` → `{ devID, sensor, time, value, unit }`
  per pair. A sensor that never reported returns `time`/`value` = `"N/A"` (dropped).
- Called via `POST /api/iosense { pairs, latest: true }` (`fetchLatest` in
  [`iosense.ts`](frontend/src/lib/iosense.ts)); polled every **60 s** and
  independent of the Duration picker. Auth failures return **401** (not empty data).
- Freshness rule (`liveReading`, `LIVE_FRESH_MS`): a reading **≤ 1 hour old** is
  fresh. If a sensor has no fresh reading the card gets a **red border** and
  still shows the **last reading received** with its timestamp (`NA` only if the
  sensor never reported). Multi-sensor cards (average / scalePct) use the fresh
  sensors when any exist, else the last readings of all sensors.
- This endpoint does **not** count toward the device rate limit below (verified
  2026-09-28: 5 × 24-device calls, windowed call still accepted).
- **PGS Live tab** (rows 166–253, 88 cards) uses the same endpoint, configured by
  label in `PGS_LIVE_CONFIGS` ([`liveConfigs.ts`](frontend/src/lib/liveConfigs.ts)):
  86 cards on devices `TPSGCPGS_A1…A9` (SIL→A3, NH3→A1, NO2→A2, TMA→A8,
  CH4→A4, H2→A5, PH3→A6, AR→A7, BCL3→A9). Card names, sensors and units follow
  "Audit sheet PGS.pdf" (2026-11-05), except `SIL_CONS_01` / `AR_CONS_01`, which
  were removed from this tab on request and stay on PGS Consumption. **psi** on
  pressure cards, no unit on `*_STS1`/`*_STS2`. `BCL3_P1_STS1/STS2` (device but
  no sensor) have no config → NA.
- **PGS Consumption tab** (rows 254–270, 17 cards) is windowed
  (`getAutoDownSampledData`), configured by label in `PGS_CONSUMPTION_CONFIGS`
  ([`cardConfigs.ts`](frontend/src/lib/cardConfigs.ts)). Names, sensors and
  units follow the user's sheet of 2026-12-09 (cards renamed `_01` → `_011`,
  `TMA_CONS_02` → `TMA_CONS_012`; `BCL3_CONS_012` added after `BCL3_CONS_011`).
  `op: "latest"` = latest weight in the window: TMA_WT_01/02 = A8·D2/D5,
  BCL3_WT_01–04 = A9·D2–D5 (kg).
  **06:00 cards** (`op: "todayAt6"`, user request 2026-12-09): the value of the
  sensor logged between **06:00:00 and 06:00:04** (browser local time = IST) on
  the day the dashboard is open, as recorded (no calculation); **NA** if no data
  point falls in those 5 s (also before 06:00). Not tied to the Duration picker.
  NH3_CONS_011 = B1·D5, N2O_CONS_011 = B1·D37, CH4_CONS_011 = B1·D29,
  H2_CONS_011 = B1·D21, PH3_CONS_011 = B1·D46 (kL); SIL_CONS_011 =
  `TPSGCPGS_MANUAL`·D0 and AR_CONS_011 = `TPSGCPGS_MANUAL`·D1 (kg). Fetched in a
  separate `getAutoDownSampledData` call over 05:59:59 → 06:00:05 with
  **downscale 1** (the route honours a caller `downscale` only for windows
  ≤ 10 min); re-read daily at 06:01:05. Real data 2026-12-01…09: B1 logs about
  once a minute at :32–:33 s past the minute (never inside 06:00:00–06:00:04),
  so these B1 cards show NA on those days; manual entries are stored at exactly
  06:00:00.000. B1·D46 (TOL_PHOSPHINE_1_DAY_ACC) resets to ~0 daily at ~06:00.
  A consumption card shows **NA** when none of its sensors has a data point in
  the period (IOsense returns an empty entry for a silent sensor; before
  2026-12-09 that gave 0.00).
  **Stock-balance cards** (`op: "stockBalance"`): per tank, first data point of
  the tank sensor + Σ entries of its manual sensor in the period − last data
  point of the tank sensor; a two-tank card adds both tanks (not clamped, can
  be negative; NA if any tank sensor has no data point in the period; no manual
  entries → 0). `manual[i]` belongs to `numerator[i]`. First / last use the same
  06:00 boundary snap as consumption meters. Manual = `TPSGCPGS_MANUAL` (M):
  TMA_CONS_011 = A8·D2 + M·D2, TMA_CONS_012 = A8·D5 + M·D3,
  BCL3_CONS_011 = (A9·D2 + M·D4) + (A9·D3 + M·D5),
  BCL3_CONS_012 = (A9·D4 + M·D6) + (A9·D5 + M·D7) (kg).
  `…_MANUAL` devices are fetched at ≤ 60 s downscale so entries never merge.

## IOsense device rate limit (windowed data)
- `getAutoDownSampledData` allows **100 devices per 30-second window** per
  account. Over the limit it answers **HTTP 200** with `success: false` and
  `"Device rate limit exceeded … Retry after N seconds"` — i.e. empty data.
- The consumption tab needs **253 pairs / 189 devices**, so a single page load
  cannot fetch them all within one window; rejected chunks show as `NA`.
- **Fixed 2026-10-01** (`iosenseServer.ts`): every chunk passes a server-wide
  budget of **90 devices / 30 s** (`acquireDevices`); a rate-limit refusal still
  slipping through waits the advised "Retry after N" and retries (≤ 4×). A full
  consumption load now completes in ~70 s instead of leaving most cards NA.
- **Token order:** `IOSENSE_TOKEN` (.env) is tried first; once it 401s it is
  marked dead and the portal-exchanged Bearer in `frontend/.iosense-auth-token`
  is used. Shrinking retries are skipped on a 401 so a dead token doesn't burn
  the rate budget.

## Configured cards
Config lives in [`frontend/src/lib/cardConfigs.ts`](frontend/src/lib/cardConfigs.ts),
keyed by sheet row.

| Row | Card | # numerator sensors | Divisor | Method |
|----:|------|--------------------:|---------|--------|
| 1 | SEC Cell | 13 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 2 | SEC Module | 7 | MODULE_PRODUCTION_A1(D0) | getAutoSampled |
| 3 | HVAC-HT | 7 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 4 | HVAC-LT | 61 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 5 | CDA-HT | 3 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 6 | CDA-LT | 2 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 7 | N2O2 | 2 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 8 | PEX | 30 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 9 | ZLD | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 10 | UPW | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 11 | ETP | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 12 | Lighting | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 13 | Admin | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 14 | PGS | 1 (Special_Gas_6F5) | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 15 | PEN | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 16 | Canteen | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 17 | Fire pump house | 1 (FIRE_PANEL_19F1) | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 18 | Chemical building | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 19 | STP | 2 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 20 | DG AUX and Server Room | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 21 | CompressorMain panel | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 22 | AMMONIA | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |
| 23 | SERVER ROOM | 1 | CELL_PRODUCTION_A1(D0) | getAutoSampled |

(Full sensor lists are in `cardConfigs.ts`.)

Mapping notes: rows 4–5 were configured earlier; rows 6–23 added from the
second batch. Row 14 (PGS) ← meter `Special_Gas_6F5`; row 17 (Fire pump house)
← `FIRE_PANEL_19F1`; row 8 (PEX) ← Cluster/GAS/CHEMICAL VFD panels.

## Formula cards (custom arithmetic)
Config lives in [`FORMULA_CONFIGS`](frontend/src/lib/cardConfigs.ts); computed by
`computeFormulaValue` in [`frontend/src/lib/iosense.ts`](frontend/src/lib/iosense.ts).

### Row 82 — CH_CELL_01 (kW/TR): Σ of 7 chillers
Per chiller: `contribution = consumption ÷ TR`, summed. **consumption** = the
power meter's last−first delta. **TR** (tons of refrigeration) is
running-hours-weighted, computed by `chillerTR` in
[`iosense.ts`](frontend/src/lib/iosense.ts):

- `instantaneous TR = trBase × (avg inlet − avg outlet) ÷ 3.024` (trBase = 810).
- Bucket the window by the selected period; per bucket `bucketTR = trBase × (bucket-avg inlet − bucket-avg outlet) ÷ 3.024`, weighted by `bucketRunningHours` (time-weighted hours where status D37 == 1).
- `TR = Σ(bucketTR × bucketRunningHours) ÷ Σ runningHours`; falls back to the whole-window instantaneous TR when running hours = 0.
- Temperatures are averaged **then** subtracted (never per-sample ΔT). 3.024 is fixed.

| # | Power meter | TR inlet | TR outlet | Status |
|--:|-------------|----------|-----------|--------|
| 1 | TPSGHTCSS_W1(D410) | TPSLCH_A(D16) | TPSLCH_A(D22) | TPSLCH_A(D37) |
| 2 | TPSGHTCSS_W1(D462) | TPSLCH_B(D8)  | TPSLCH_B(D14) | TPSLCH_B(D37) |
| 3 | TPSGHTCSS_X1(D72)  | TPSLCH_C(D9)  | TPSLCH_C(D15) | TPSLCH_C(D37) |
| 4 | TPSGHTCSS_X1(D180) | TPSLCH_D(D9)  | TPSLCH_D(D15) | TPSLCH_D(D37) |
| 5 | TPSGHTCSS_X1(D447) | TPSLCH_E(D9)  | TPSLCH_E(D15) | TPSLCH_E(D37) |
| 6 | TPSGHTCSS_Y1(D214) | TPSLCH_F(D9)  | TPSLCH_F(D15) | TPSLCH_F(D37) |
| 7 | TPSGHTCSS_Y1(D268) | TPSLCH_G(D9)  | TPSLCH_G(D15) | TPSLCH_G(D37) |

Caveat: running hours are integrated over the downsampled status series
(~240 pts/window). For exact reference-matching, the status sensor may need
finer sampling.

### Row 83 — CH_MOD_01 (kW/TR): Σ of 4 chillers
Per chiller: `consumption ÷ TR`. TR is running-hours-weighted (same algorithm as
CH_CELL_01), `TR = 810 × (avg inlet D25 − avg outlet D26) ÷ 3.024`; trBase = 810,
divisor 3.024 fixed. Status flag = **D0** (1 = Running).

| # | Power meter | Inlet (D25) | Outlet (D26) | Status (D0) |
|--:|--------------|----------|----------|----------|
| 1 | TPSGHTCSS_M1(D442) | TPSGMHVAC_A14(D25) | TPSGMHVAC_A14(D26) | TPSGMHVAC_A14(D0) |
| 2 | TPSGHTCSS_N1(D2)   | TPSGMHVAC_A15(D25) | TPSGMHVAC_A15(D26) | TPSGMHVAC_A15(D0) |
| 3 | TPSGHTCSS_N1(D295) | TPSGMHVAC_A16(D25) | TPSGMHVAC_A16(D26) | TPSGMHVAC_A16(D0) |
| 4 | TPSGHTCSS_P1(D206) | TPSGMHVAC_A17(D25) | TPSGMHVAC_A17(D26) | TPSGMHVAC_A17(D0) |

## Status
- Configuration: **stored** in the cards (demo source replaced).
- Live values: **pending connection** — needs IOsense base URL + credentials
  (see `.env.example`) and/or the `iosense-sdk` MCP reconnected so the exact
  `getAutoSampled` signature can be confirmed. Cards show a **LIVE** badge and a
  "—" placeholder until then.

## TODO to go live
1. Provide IOsense base URL + login credentials in `frontend/.env`.
2. Confirm `getAutoSampled(deviceId, sensorId, startTime, endTime, …)` signature.
3. Implement `src/services/iosense.ts` (login → token → getAutoSampled) and a
   server route to compute `Σ numerator / divisor` per card config.

### Row 84 — CA_CELL_01 (kWh/m³): compressed-air specific energy
`Σ consumption(meters) ÷ ( 60 × runHours(TPSGCCDA_C3 D1 > 1) × (avg D1 + avg D3) )`.
Numerator = boundary-anchored consumption of the energy meters; denominator =
air volume (avg flow × 60 min/hr × hours the flow gate D1 exceeds 1).

| Part | Sensors |
|------|---------|
| Numerator (Σ consumption) | TPSGHTCSS_Y1(D160), TPSGHTCSS_Y1(D1), TPSGHTCSS_X1(D126) |
| Flow (avg × 60 × hrs) | TPSGCCDA_C3(D1), TPSGCCDA_C3(D3) |
| Running-hours gate | TPSGCCDA_C3(D1) > 1 |

### Row 85 — CA_MOD_01 (kWh/m³): compressed-air specific energy (module)
`Σ consumption(meters) ÷ ( 60 × runHours(TPSGMCDA_C3 D1 > 1) × avg D1 )`.

| Part | Sensors |
|------|---------|
| Numerator (Σ consumption) | TPSGHTCSS_N1(D62), TPSGHTCSS_P1(D146), TPSGHTCSS_N1(D355) |
| Flow (avg × 60 × hrs) | TPSGMCDA_C3(D1) |
| Running-hours gate | TPSGMCDA_C3(D1) > 1 |
