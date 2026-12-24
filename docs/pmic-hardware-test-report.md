# PMIC comparison report

The adaptive sampling change is an experimental candidate. Adoption requires a measured improvement with GNSS, motion, battery protection and log integrity within the limits in the [test plan](pmic-hardware-test-plan.md).

## Device and measurement status

The attached USB inventory did not identify a Thingy:91 X or a Power Profiler Kit II. The device hardware revision, installed application and modem versions, active settings, and recovery path could not be verified. Physical A/B measurement, USB movement/charging regression, watchdog fault injection, and soak are **BLOCKED**. No device was written during this evaluation.

| Mode / build | Runs | Battery-only time | Mean mA | Q mAh | Fix rate / p95 TTFF | Uplinks / queue drops / resets | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Stationary A0 / A1 | | | | | | BLOCKED |
| Stationary B1 | | | | | | NOT_RUN |
| Stationary B2 | | | | | | BLOCKED |
| Walking A0 / C | | | | | | NOT_RUN |
| Normal moving A0 / C | | | | | | NOT_RUN |
| Vehicle A0 / C | | | | | | NOT_RUN |
| Soak R | | | | | | NOT_RUN |

There is no measured saving or runtime estimate from this comparison. Nominal battery capacity and past PMIC summaries are unsuitable as the test's baseline. Bench and motion runs should first identify the installed image and preserve its recovery procedure. Keep the adaptive flag off for ordinary deployments until paired measurements pass.

## Compile checks

Clean source baseline `e7e0e80` compiled for `thingy91x/nrf9151/ns` with the tracked standard partition map, power, ADXL/BMI/BMM350 motion, Wi-Fi and cellular Ground Fix, A-GNSS/P-GPS, and FOTA. The test added the sysbuild Wi-Fi scan-only fragment and public test settings for FOTA. The resulting signed images use test credentials and cannot establish compatibility with a device's installed boot chain.

| Build | Application flash | Application RAM | Compile result |
| --- | ---: | ---: | --- |
| Standard baseline source (A0) | 460,940 / 819,200 B | 218,944 / 227,992 B | PASS |
| Standard experiment disabled (A1) | 461,360 / 819,200 B | 218,944 / 227,992 B | PASS |
| Standard adaptive sampling enabled (B2) | 461,668 / 819,200 B | 218,968 / 227,992 B | PASS |
| Vault, autonomous and power, experiment disabled | 194,600 / 688,128 B | 155,384 / 211,608 B | PASS |

B2 adds 308 B of flash and 24 B of application RAM relative to A1 in this build. The standard profile leaves 9,024 B of linked RAM space. Runtime stack and heap headroom still need measurement. The B2 image includes the adaptive flag and PMIC encoder. Hashes, maps, configuration, DTS and test images are retained as local build artifacts.

The full-feature vault build with the tracked vault map failed on the baseline because the map lacks required Ground Fix and other partitions. A temporary diagnostic map retaining those partitions exposed a separate Wi-Fi sysbuild dependency. The standard build above passed with its tracked layout and the Wi-Fi sysbuild option. A separate clean build of the tracked vault map with autonomous, vault and power layers also passed with the adaptive flag off. Both supported layouts retain their existing partitions.

B1 was left as a separate candidate. The public driver evidence distinguishes inexpensive cached channel retrieval from a live VBUS I²C read. The latter remains necessary between full health acquisitions in this experiment. Sensor PM, PMIC or SoC watchdog, early power-loss action, boot monitor, persistence and Ship/Hibernate require the verified dependencies and recovery evidence listed in the [capability audit](pmic-capability-audit.md). The pinned SDK profile lacks v2 SOH support.

## Host checks

The frozen dependency install, lint, type checks, schema generation check, application builds, 154 API tests, 21 Web unit tests, motion-capture script test, 12 firmware host suites, and 26 OSM/terrain Python tests passed. The separate FOTA PSA host verification passed using CMake from the pinned toolchain. The responsive browser suite included a synthetic adaptive PMIC reading with sample counts and coverage. Host fixtures covered separate legacy and adaptive statistics, time-weighted estimates, duplicate and missing samples, clock reversal, source discontinuity, non-finite values, null versus zero, and protection counters with reused SOC. Synthetic payloads establish encoding and display behavior. They provide no energy or accuracy evidence for the physical device.
