# Power management (v1.3)

The power extension is opt-in. The current production autonomous image retains the normal 30-second location, 60-second environmental and 300-second upload targets. Enabling an alternate mode changes the requested cadence; a GNSS measurement target does not guarantee a fix.

| Effective mode | GNSS target | Environment | Upload |
| --- | ---: | ---: | ---: |
| `normal_moving` | 30 s | 60 s | 300 s |
| `stationary` | 1800 s | 300 s | 1800 s |
| `high_accuracy` | 5 s | 30 s | 60 s |
| `eco_moving` | 300 s | 300 s | 900 s |
| `low_power` | 3600 s | 900 s | 3600 s |
| `usb_power` | 5 s | 30 s | 60 s |
| `critical_reserve` | Held | Minimal | Held |

These are target schedules from the v1.3 specification. The actual supported policy and fields must be checked against the build configuration and hardware tests. Automatic motion-based stationary classification remains disabled until validated; an unknown motion state does not imply stationary. Critical reserve suspends new uploads and preserves the existing queue. Any in-flight bounded HTTPS request may complete before the radio is deactivated. SIM binding and the existing Onomondo trial budget are independent of power mode.

Low-battery policy is distinct from the PMIC's hardware battery cut-off. Thresholds under evaluation are 20% warning, 10% low power, and 5% reserve. Recovery requires sustained readings above the recovery threshold or stable USB supply. The application must not change the board's charging voltage/current or battery protection settings.

The v1.3 power telemetry configuration and backend capability must be enabled together after compatibility and hardware verification. An older image continues to send its original health records. Mode values, unknown measurements, and reasons are retained as observations, not reconstructed with fabricated defaults. The owner-scoped power history and estimate are read-only for the initial release.

The autonomous LTE implementation combines queued records into bounded HTTPS requests, checks each record ID in the server ACK, and deactivates LTE after a burst. PSM, eDRX, RAI, motion wake and intermittent-GNSS power comparisons still require SDK and hardware verification. No radio sleep-current or runtime target has been measured for the complete board.
