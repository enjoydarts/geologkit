# Power measurement and runtime evaluation

Until calibrated measurements are available, battery runtime calculations are planning scenarios only. For an illustrative nominal capacity of 1,350 mAh and assumed usable capacity of 90% (1,215 mAh):

| Duration | Target average battery-side discharge current |
| -------- | --------------------------------------------: |
| 24 hours |                                      50.63 mA |
| 3 days   |                                      16.88 mA |
| 7 days   |                                       7.23 mA |
| 14 days  |                                       3.62 mA |

The scenario calculation is `effective_mAh / average_mA` hours. For example, an assumed 8 h/day at 15 mA and 16 h/day at 3 mA uses 168 mAh/day, or about 7.23 days under those assumptions. Actual battery capacity and board current must be measured for a runtime claim.

Use the manufacturer's Thingy:91 X current-measurement guidance and compatible external instrumentation. Verify board revision, measurement rail, supply voltage, meter range and peak load rating before connecting equipment. Do not alter the supplied battery, charging parameters or protection circuitry. Keep testing within equipment operating limits.

## Compare representative workloads

Use the same battery, firmware image, SIM, temperature, workload and sampling targets for comparisons. Record USB and charging state, timestamps and data coverage, GNSS attempts and fixes, radio attachment and HTTPS periods, queued and acknowledged records, and deliberate mode changes. Include stationary, normal movement, high-accuracy versus normal operation, coverage loss and recovery, and USB/charging transitions.

Compare charge per successful fix, upload and day of equivalent telemetry. A reduction in observation completeness is not an energy-efficiency improvement. Validate stationary entry, sustained hold, false stationary behavior during travel and movement-triggered return to normal GNSS before attributing savings to an adaptive policy.

Without an external meter, record SOC over an uninterrupted battery-only session and report elapsed duration, observed SOC change, gaps and unknown intervals. Sparse PMIC current samples are not a precise charge integral. Preserve raw observations and evaluate runtime estimates against later measured reserve arrival times rather than using the same data for both calibration and evaluation.

For battery-only sessions, use a safe workload and stop if telemetry becomes stale, the device repeatedly restarts, or the battery approaches its documented low threshold. Do not intentionally discharge a device to critical reserve for validation. Firmware policy fixtures can test threshold logic without crossing thresholds on hardware.

Manufacturer reference: [Thingy:91 X product guide](https://docs.nordicsemi.com/r/bundle/ug_thingy91x/page/ug/thingy91x/intro/frontpage.html).
