# Battery model and measurement

Thingy:91 X has a nominal 1,350 mAh rechargeable battery. The application uses the Nordic nRF Fuel Gauge library with the LP803448 model in `firmware/app/third_party/nordic`, from Asset Tracker Template v1.2.9. The fuel gauge is a model-based state-of-charge estimate. The existing voltage reading is reported in millivolts, and the firmware updates the internal gauge at approximately one-second cadence.

The power extension measures nPM1300 battery-side current and temperature, where the SDK driver exposes them, and distinguishes the VBUS power source from charging status. The telemetry convention is positive current for discharge and negative current for charging; validate both signs against the board in a controlled charge/discharge transition. Zero current is a valid reading; unavailable readings remain null or omitted. The temperature is the battery gauge temperature and is distinct from the environmental BME680 reading. A USB-connected battery with zero current does not establish the total device power consumption.

Model ID and SOC quality identify which algorithm generated a reading. Confirm the physical battery model against the board and allow the gauge to converge with representative loads. Effective full capacity, state of health, precise charge integration and fuel-gauge state across reboot require independent measurement or verified SDK support. The nominal 1,350 mAh capacity must not be treated as measured effective capacity. No arbitrary voltage-to-percentage curve is used.

- Nordic Thingy:91 X product information: https://www.nordicsemi.com/Products/Development-hardware/Nordic-Thingy-91-X
- Nordic nPM1300/1304 Fuel Gauge application note: https://docs.nordicsemi.com/r/bundle/nan_045/page/app/nan_045/npm1300_fuel_gauge.html
- Pinned model source: https://github.com/nrfconnect/Asset-Tracker-Template/blob/v1.2.9/app/src/common/lp803448_model.h

## PMIC experiment measurement

The optional adaptive sampling profile reports an estimated battery-only current and the duration covered by its observations. SOC is still a model estimate. State of health requires a supported fuel-gauge interface and a validated battery model, and remains unavailable for the current profile. [PMIC measurement contract](pmic-power-management.md)
