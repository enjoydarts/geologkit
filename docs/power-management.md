# Adaptive power management

Adaptive power behavior is an opt-in firmware capability. The normal schedule targets a location observation every 30 seconds, environmental sampling every 60 seconds, and upload every 300 seconds. A target cadence is a request to the firmware; it does not guarantee a GNSS fix or delivery at that interval.

| Effective mode     | GNSS target | Environment target | Upload target |
| ------------------ | ----------: | -----------------: | ------------: |
| `normal_moving`    |        30 s |               60 s |         300 s |
| `stationary`       |       600 s |              300 s |         900 s |
| `long_stationary`  |      3600 s |              300 s |         900 s |
| `walking`          |        20 s |               60 s |         300 s |
| `cycling`          |        10 s |               60 s |         120 s |
| `vehicle`          |         5 s |               30 s |          60 s |
| `high_accuracy`    |         5 s |               30 s |          60 s |
| `eco_moving`       |       300 s |              300 s |         900 s |
| `low_power`        |      3600 s |              900 s |        3600 s |
| `usb_power`        |         5 s |               30 s |          60 s |
| `critical_reserve` |        Held |            Minimal |          Held |

On battery power, the firmware can select the nRF modem GNSS performance duty-cycling mode for `normal_moving`, `walking`, `cycling`, and `vehicle` when GNSS is allowed and the configured interval is 1–30 seconds. This keeps continuous tracking and PVT updates enabled while the modem duty-cycles GNSS reception when conditions permit. USB-powered operation and `high_accuracy` retain full GNSS performance. Stationary and other intervals above 30 seconds already use bounded intermittent acquisition. The schedule and upload cadence do not change. Health records may include `gnss_psm_performance_configured` when the modem accepted the performance duty-cycling setting, or `gnss_psm_performance_unavailable` if the requested setting could not be applied. Configuration acceptance alone does not measure the GNSS receiver's actual duty cycle. Duty cycling can affect fix availability and time to first fix; its battery benefit and location quality depend on the board, antenna, sky view, and motion, so verify both on representative hardware before making runtime claims.

With optional nRF Cloud GNSS assistance enabled, the uplink first uses any current cached P-GPS prediction for GPS ephemerides. A-GNSS provider attempts have a four-hour minimum interval under ordinary conditions. During continuous acquisition with recent repeated no-fix observations spanning at least 30 minutes, a recovery attempt may occur after two hours. Long-stationary operation uses the ordinary interval. P-GPS keeps six four-hour predictions and explicitly refills the cache when current predictions are unavailable, with a two-hour minimum interval between refill attempts. Both dispatch times survive reboot in the existing budget storage. Requests run during existing authenticated LTE sessions and remain subject to the owner's cloud usage policy and grant availability. These intervals control assistance downloads; the GNSS sampling cadence is independent.

With automatic mode enabled on battery power, valid quiet accelerometer windows can permit stationary entry when activity interrupt capability is available. Confirmed quiet over a longer interval can select long-stationary behavior, targeting a GNSS acquisition about once per hour with a maximum acquisition window of 120 seconds. Ground Fix fallback requests in this mode have a minimum cooldown of one hour and remain subject to cloud budget and other cooldown limits. Environmental sampling and uploads target 300 and 900 seconds respectively. Movement resumes the moving schedule. Earlier firmware may report GNSS held in this mode; use the device-reported interval to determine its effective schedule.

Movement classes use recent GNSS speed observations with hysteresis: walking below 2.5 m/s, cycling below 8 m/s, and faster travel as vehicle. Brief low or missing speed may retain a committed vehicle cadence for up to 90 seconds when supporting speed and motion evidence remain fresh. These are sampling categories, not verified transport modes.

Activity, USB or manual settings, incomplete or stale motion evidence, and battery protection can override automatic scheduling. Manual modes retain their configured schedules. Critical reserve suspends new uploads and preserves the existing queue; an in-flight bounded HTTPS request may finish before radio deactivation. A GNSS interval is not a promise of a position fix.

Firmware configurations may expose intervals for automatic modes. The current configuration ranges are stationary 300–900 seconds, walking 15–30 seconds, cycling 5–10 seconds, vehicle 1–5 seconds, and a long-stationary threshold of 1800–86400 seconds. Defaults are 600/20/10/5/1800 seconds. Remote configuration uses versioned delivery and device acknowledgement. The device reports `adaptive_schedule_supported` on its authenticated configuration poll; older devices receive the compatible configuration fields. Verify the supported ranges against the firmware version and hardware profile in use.

Low-battery policy thresholds are software behavior distinct from the PMIC hardware cutoff. The policy uses 20% warning, 10% low power and 5% critical reserve. Policy fixtures cover warning, low-power and reserve behavior; do not intentionally drain hardware to these thresholds. Recovery and charging behavior must not modify board charging voltage, current, or protection settings.

Power telemetry and backend support must be compatible with the firmware profile before enabling them. Unknown measurements and reasons should remain unknown rather than being filled with fabricated defaults. Runtime or battery-saving claims require representative hardware measurements; see [power measurement and runtime evaluation](power-benchmark.md).

The autonomous LTE implementation batches queued records into bounded HTTPS requests, checks each record ID in the server acknowledgement, and deactivates LTE after a burst. Radio sleep-current, PSM, eDRX, RAI, motion-wake and intermittent-GNSS behavior depend on the SDK and board and require target verification before drawing power conclusions.

When automatic battery operation has at least 30 queued batches, a catch-up dispatch can issue up to six requests within a bounded 120-second extension. This requires known SOC above 20%, normal automatic mode and no protection warning. The next wait can shorten to 120 seconds after a successful dispatch while a substantial backlog remains. Manual modes, low/critical protection, trial limits, failed dispatch backoff and exact acknowledgement semantics take precedence. Ordinary timing resumes after the backlog falls below the threshold.

## Runtime estimates

The owner-scoped `GET /api/devices/:id/power/estimate` endpoint accepts a six-to-24-hour query. It uses continuous, recent battery-only and non-charging health observations, consistent boot and valid observation times, at least 3 percentage points of SOC decline and at least 70% battery-only coverage. Medium quality additionally requires at least 24 observations, 12 hours of data and 90% coverage. Freshness considers the reported sampling and upload intervals with a 15-minute minimum and two-hour maximum. Mixed-mode estimates use the overall observed SOC decline and assume that the workload mixture continues. Incomplete evidence returns unavailable. This calculation is an estimate based on reported gauge values, so later battery-only measurements are required to evaluate accuracy.

## Safe collection and transition checks

For battery-only observation, start with a safely charged battery, record the firmware version, mode, boot identifier and workload, then disconnect USB without rebooting. End the session and reconnect USB if telemetry becomes stale, the device repeatedly restarts, or SOC approaches the documented low threshold. Reconnecting USB ends a battery-only measurement window. Preserve raw health records and their timestamps.

For charge/discharge reporting, observe an ordinary battery-powered interval, connect USB and confirm the reported USB source and charging state, then disconnect USB and confirm battery source and discharge direction. The fuel gauge current sign is normalized by firmware to positive for discharge and negative for charging. Do not change PMIC charging settings.
