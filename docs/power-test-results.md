# Power extension test results

Device: Nordic Thingy:91 X, PCA20065. SDK: nRF Connect SDK v3.2.0. Existing production image: autonomous firmware 0.1.3 (Onomondo production profile).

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

The production image uses the normal cadence. Long-duration battery calibration and automatic mode changes remain gated on the hardware tests above.
