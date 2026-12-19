# Power measurement and runtime evaluation

The initial 24-hour continuous logging gate is retained. Seven days is a stretch goal for a defined mixture of stationary and moving workloads. Until a calibrated measurement is available, the following calculations are planning scenarios.

Using the nominal 1,350 mAh battery and an assumed 90% usable capacity (1,215 mAh):

| Duration | Target average battery-side discharge current |
| --- | ---: |
| 24 hours | 50.63 mA |
| 3 days | 16.88 mA |
| 7 days | 7.23 mA |
| 14 days | 3.62 mA |

The scenario calculation is `effective_mAh / average_mA` hours. An assumed 8 h/day at 15 mA and 16 h/day at 3 mA uses 168 mAh/day, giving about 7.23 days under those assumptions. The actual battery capacity and board current have not been measured at those values.

For precise measurements, use the manufacturer's Thingy:91 X current-measurement documentation and compatible external instrumentation. The included measurement adapter does not itself log the current. Verify the board revision, rail, supply voltage, meter range and peak load rating before connection. Do not alter the supplied battery, charging parameters or protection circuitry. Keep the test within the documented equipment operating conditions.

Compare the same battery, image, SIM, temperature, workload and sampling targets. Log charging and USB state, actual timestamps and coverage, GNSS attempts/fixes, radio attach/HTTPS periods, queued and ACKed records, and any deliberate mode changes. Measure stationary, normal movement, high-accuracy versus normal, coverage loss and recovery, and USB/charging transitions. Compare charge per successful fix, upload, and day of equivalent telemetry; a drop in observation completeness is not an energy-efficiency improvement.

Without an external meter, record SOC over an uninterrupted battery-only session to the configured reserve threshold. Report elapsed duration and observed SOC change, with gaps and unknown intervals. An estimate based on sparse PMIC current samples is not a precise charge integral. Preserve raw observations and evaluate runtime estimates against later measured reserve arrival times, rather than using the same data for calibration and evaluation.

Manufacturer reference: https://docs.nordicsemi.com/r/bundle/ug_thingy91x/page/ug/thingy91x/intro/frontpage.html
