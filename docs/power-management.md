# Power management (v1.3)

The adaptive power extension is opt-in. The production autonomous image defaults to the normal 30-second location, 60-second environmental and 300-second upload targets. Owners can configure the device schedule remotely, and the device persists the desired version before acknowledging it over authenticated LTE. Enabling an alternate mode changes the requested cadence; a GNSS measurement target does not guarantee a fix.

| Effective mode     | GNSS target | Environment | Upload |
| ------------------ | ----------: | ----------: | -----: |
| `normal_moving`    |        30 s |        60 s |  300 s |
| `stationary`       |      1800 s |       300 s | 1800 s |
| `high_accuracy`    |         5 s |        30 s |   60 s |
| `eco_moving`       |       300 s |       300 s |  900 s |
| `low_power`        |      3600 s |       900 s | 3600 s |
| `usb_power`        |         5 s |        30 s |   60 s |
| `critical_reserve` |        Held |     Minimal |   Held |

These are target schedules from the v1.3 specification. The actual supported policy and fields must be checked against the build configuration and hardware tests. Automatic motion-based stationary classification remains disabled until validated; an unknown motion state does not imply stationary. Critical reserve suspends new uploads and preserves the existing queue. Any in-flight bounded HTTPS request may complete before the radio is deactivated. SIM binding and the existing Onomondo trial budget are independent of power mode.

Low-battery policy is distinct from the PMIC's hardware battery cut-off. Thresholds under evaluation are 20% warning, 10% low power, and 5% reserve. Recovery requires sustained readings above the recovery threshold or stable USB supply. The application must not change the board's charging voltage/current or battery protection settings.

The v1.3 power telemetry configuration and backend capability must be enabled together after compatibility and hardware verification. An older image continues to send its original health records. Mode values, unknown measurements, and reasons are retained as observations, not reconstructed with fabricated defaults. The owner-scoped power history and estimate are read-only for the initial release.

The autonomous LTE implementation combines queued records into bounded HTTPS requests, checks each record ID in the server ACK, and deactivates LTE after a burst. PSM, eDRX, RAI, motion wake and intermittent-GNSS power comparisons still require SDK and hardware verification. No radio sleep-current or runtime target has been measured for the complete board.

On 2026-12-20, a SORACOM Air plan-D Thingy:91 X acknowledged config v1, then v2 with GPS/environment/upload targets of 45/90/120 seconds. The device health observation reported exactly those effective targets over USB diagnostics. Version 3 restored 30/60/300 seconds and production D1 recorded its applied ACK. The runtime estimate is computed from production health observations by `GET /api/devices/:id/power/estimate`; it requires a continuous, recent battery-only window and is unavailable when the evidence is incomplete. Automatic battery cutover and a full 24-hour battery-only session remain unverified.

## Safe battery-only collection

Use an already provisioned and started production device with the normal mode and SORACOM Air plan-D. Start with the battery charged and USB telemetry confirming the charger state, then disconnect USB without rebooting. Leave the logger running for 24 hours in a representative, documented workload. Keep the device in its normal safe operating environment; do not deliberately discharge it toward the low or critical thresholds. Check the device page or owner API periodically for fresh health receipts, battery source, SOC, charging state, current, mode and queue depth. Stop the session and reconnect USB if telemetry becomes stale, the device repeatedly restarts, or the battery reports 15% SOC or lower. Reconnecting USB ends the battery-only estimator window.

After the session, preserve its start/end UTC times, device boot ID, firmware version, configured mode, and the unmodified health records. The estimator accepts a six-to-24-hour query and requires battery-only/non-charging observations, consistent boot and mode, known observation times, current records, at least 3 percentage points of SOC decline, and at least 70% classified battery-only coverage. Its `medium` quality additionally requires at least 24 observations, 12 hours of data, and 90% coverage. Review the estimate only after the last report has arrived; no response with `quality: unavailable` should be turned into a runtime claim. Repeating the session in a different workload is needed before generalizing the result.

## Safe transition checks

Validate charge/discharge reporting while SOC is comfortably above the low threshold. With a live logger, observe a battery-only interval, connect USB and confirm `power_source: usb` plus the charging state, then disconnect USB and confirm `power_source: battery` and positive normalized discharge current. Repeat once if a state transition was missed; do not change PMIC charging settings. The fuel gauge's current sign is normalized in firmware to positive for discharge and negative for charging.

The 20% warning, 10% low-power, and 5% critical-reserve logic has host tests, but no intentional real-device threshold crossing is required for this acceptance. Verify threshold behavior with the host policy fixtures and confirm ordinary hardware recovery through stable USB at normal SOC. Record a naturally reached warning if it occurs during routine use. Do not drain the device to 10% or 5% for validation. Automatic mode remains an explicit remote opt-in; a manual normal schedule does not demonstrate automatic battery cutover.
