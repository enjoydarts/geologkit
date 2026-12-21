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

The 2026-12-20 outing on v0.1.10 yielded 122 motion summaries (87 moving, 35 unknown, zero stationary). The latest received health observations from 19:14 to 20:26 JST decreased from 95.34% to 92.65% SOC. Automatic moving was recorded but stationary scheduling did not activate. A v0.1.11 candidate extends the qualified GNSS speed age to 35 seconds, retains the accuracy gates, and requires distinct low-speed fixes across at least two quiet windows spanning 60 seconds. Automatic stationary entry requires activity IRQ capability on battery power. After a confirmed successful, intentional GNSS stop, fresh quiet motion can retain the stationary schedule until the scheduled GNSS restart; activity, unusable motion, USB, manual mode, battery protection, or the restart deadline ends the hold. Missing GNSS cannot initiate stationary mode, and quiet motion during the scheduled GNSS stop remains unknown in motion telemetry. Validate entry, sustained hold, false stationary during constant-speed travel, and movement-triggered return to continuous GNSS on hardware before claiming battery savings.

Without an external meter, record SOC over an uninterrupted battery-only session to the configured reserve threshold. Report elapsed duration and observed SOC change, with gaps and unknown intervals. An estimate based on sparse PMIC current samples is not a precise charge integral. Preserve raw observations and evaluate runtime estimates against later measured reserve arrival times, rather than using the same data for calibration and evaluation.

On 2026-12-21, v0.1.13 reported 114 normal-moving health observations and no stationary transitions in eight hours, despite 360 valid motion summaries averaging approximately 0.04 m/s² dynamic RMS. GNSS-confirmed stationary entry did not activate. The v0.1.15 adaptive policy separately confirms quiet accelerometer windows, limits the stationary location interval to ten minutes, and pauses GNSS after 30 minutes of confirmed quiet until movement or unsuitable motion evidence. Health includes the quiet-confirmation duration, evidence freshness and activity IRQ availability. The public motion classification still requires its original GNSS evidence for a stationary label. Compare actual battery-only operation, stationary and moving transitions, the number of successful fixes, and telemetry completeness before evaluating runtime gains.

Manufacturer reference: https://docs.nordicsemi.com/r/bundle/ug_thingy91x/page/ug/thingy91x/intro/frontpage.html
