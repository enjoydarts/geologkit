# Power extension test results

## Latest device validation (2026-12-21 JST)

- Firmware 0.1.19 was observed live at 16:26 JST after the application-only USB update. Its 16:16:31 health sample reported battery power, stationary mode, 99.75% estimated SOC, 21.256 mA average current for the preceding health window, 299 battery-only seconds, and 0.99 current coverage. This is one five-minute health window and does not establish calibrated board current or remaining runtime.
- Earlier 0.1.18 battery-only stationary and long-stationary observations from 15:04 through 15:54 reported SOC from 98.98% to 98.90%. Five-minute current windows ranged from 1.237 to 6.506 mA. The 0.1.18 queue was between 29 and 60 pending batches across these observations, with nominal 15-minute long-stationary uploads. This sample does not establish a stable queue drain rate or long-term battery life.
- In the owner's v0.1.19 evening vehicle outing (20:01–21:56 JST), SOC fell from 99.37% to 96.75%. The battery-only health windows covered 7,073 seconds with estimated discharge of 41.48 mAh and minimum reported current coverage of 96.7%. Over the wider 17:00–21:57 window, long-stationary health readings averaged 2.55 mA (37 samples), stationary 4.18 mA (9 samples), and vehicle 39.21 mA (8 samples). GNSS recorded 52/65 outbound and 68/93 return fixes, with maximum observed speeds of 50.2 and 43.5 km/h respectively. Motion summaries included 344 moving and 63 unknown windows, and stationary/long-stationary transitions worked. The vehicle cadence was selected intermittently (eight health observations, 5-second GNSS target), falling back to normal mode between classifications. Policy version 6 adds a bounded vehicle hold to address such gaps. The next field outing must verify the hold, actual track completeness, data use and battery consumption. Peak reported queue was 97 batches; records continued to be delivered. These are gauge-reported values and unmatched operating conditions, not a calibrated capacity or runtime measurement.
- The production estimate of remaining hours is still unavailable from these short windows. Continue the documented 24-hour battery-only run with the normal cadence before drawing a runtime conclusion.

Device: Nordic Thingy:91 X, PCA20065. SDK: nRF Connect SDK v3.2.0. Initial production image: autonomous firmware 0.1.3 (Onomondo production profile).

## Measurements before v1.3

- The hardware nPM1300/LP803448 fuel gauge path returned a valid estimated SOC and voltage. During the Onomondo field trial an environment and health batch saved via LTE contained a battery estimate of 99%, battery voltage 4,174 mV and `charging: false`. These were USB-connected observations.
- The Onomondo production image transmitted 66 actual queued telemetry records in two acknowledged HTTPS requests, including 18 health records. TLS authentication, exact ACK retirement, queue retention and network time acquisition were observed.
- The optional HUK-backed credential vault image compiled but did not emit application UART output on the tested unit after authorized flashing. The standard layout restored operation; the physical HUK availability remains unconfirmed. There was no new hardware-key write.

## v1.3 production observation (2026-12-19 JST)

- API and Web deployed with power telemetry enabled. D1 migrations `0010_route_recovery.sql` and `0011_power_rollups.sql` applied successfully with the owner's approval. An actual LTE-delivered power record produced five hourly power rollup rows.
- The initial standard-layout v1.3 test boot reported USB power, charge complete, 98.88% estimated SOC, 4,174 mV and 18.05 °C. Its current conversion and coverage fields were not validated. The record is retained as an immutable observation; `policy_version: 1` identifies the initial implementation.
- Firmware 0.1.4 (`policy_version: 2`) corrects the A-to-mA conversion using the SDK driver's units and derives coverage from elapsed uptime. With USB connected, the corrected device reported 99.2% estimated SOC, 4,179 mV, 18.05 °C, charge complete, 0.0 mA, 60 current samples, 0.984 sample coverage and 0 battery-only seconds. It established LTE and received two HTTP 200/validated acknowledgements for 22 and 3 records. The battery model's absolute accuracy remains unverified.
- During the owner's 2026-12-19 outdoor battery-powered test, production D1 received 98 battery-only health observations by 21:14 JST, averaging 37.5 mA reported discharge current, with a minimum reported SOC of 94.16%. At an earlier checkpoint the device had recorded 59 valid GNSS fixes in total. LTE receipts continued after disconnecting USB. These observations are fuel-gauge-reported estimates; calibrated board-average energy and battery runtime remain unmeasured.
- Host firmware tests, strict GCC compilation, contract/schema checks, API tests and Web checks passed. The pinned NCS v3.2.0 image linked with 178,180 bytes application flash and 164,768 bytes RAM. Serial app-only update used the standard partition layout, preserving the queue location and boot stages. Automatic adaptive power remains disabled until hardware protection tests pass.

## Tests outstanding on hardware

- Charging transition, calibrated board current and charge-complete distinction across transitions. Battery-only discharge sign and USB/charge-complete observations are now established.
- Actual battery-only 24-hour operation, charge/discharge transitions, low/critical reserve transitions, false-warning rate, and recovery. Use synthetic threshold fixtures before hardware protection tests; do not force complete discharge.
- Per-mode board-average current from suitable measurement equipment; GNSS/PSM/eDRX/RAI comparisons, field GNSS fixes and motion wake accuracy. The 3-day and 7-day targets remain unmeasured.
- Runtime estimator calibration on valid, separate battery-only sessions and evaluation using actual reserve-threshold times. No measured remaining-hours claim is available yet.

## 24-hour battery-only acceptance procedure

The current production estimate is calculated server-side from actual health records; firmware does not emit a remaining-hours prediction. The API accepts estimate windows from 6 to 24 hours and rejects a stale window. To produce an eligible dataset:

1. With the device on the normal 30/60/300-second schedule, record its firmware version, current mode, boot ID, UTC time, and initial SOC while the battery is charged. Do not reboot at the start of the run.
2. Disconnect USB and run the device for 24 hours under a documented representative workload. Keep the configured SIM and mode unchanged. Confirm fresh production receipts and `power_source: battery` during the run; note any gaps, restarts, radio failures, or queue backlog.
3. Stop the battery-only interval by reconnecting USB after 24 hours. Do not target an empty battery or the 10%/5% policy thresholds. Stop earlier and reconnect if the device repeatedly restarts or SOC reaches 15%.
4. Preserve the raw production records and request the estimate for the exact start/end window with `reserve_soc_pct=5`. The estimator requires consistent boot and mode, known ordered observation timestamps, battery-only/non-charging observations, current data, at least 3 percentage points of SOC decrease, and at least 70% classified coverage. `medium` quality requires at least 24 observations, 12 hours, and 90% coverage. Keep `unavailable` results as unavailable; do not infer a runtime.
5. Repeat separately under a different workload before claiming a general runtime. A single session describes only that session and the fuel-gauge estimate; it does not establish calibrated board current or battery capacity.

For safe power transitions at normal SOC, collect live battery-only telemetry, connect USB and verify `usb` plus charging state, then disconnect USB and verify `battery` plus normalized positive discharge current. The firmware's normalized convention is positive while discharging and negative while charging. Low/critical policy thresholds are validated with host fixtures; hardware testing must not intentionally drain the unit to those thresholds. USB recovery can be checked at normal SOC by observing VBUS remain stable for 30 seconds and the effective mode return to the requested schedule when automatic policy is enabled.

The production image uses the normal cadence. Long-duration battery calibration and automatic mode changes remain gated on the hardware tests above.
