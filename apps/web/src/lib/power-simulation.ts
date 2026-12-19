export type PowerScenario = {
  movingHours: number;
  stationaryHours: number;
  movingCurrentMa: number;
  stationaryCurrentMa: number;
  availableCapacityPct: number;
  startSocPct?: number;
  reserveSocPct?: number;
};

export function simulateBatteryRuntime(scenario: PowerScenario) {
  const {
    movingHours,
    stationaryHours,
    movingCurrentMa,
    stationaryCurrentMa,
    availableCapacityPct,
    startSocPct = 100,
    reserveSocPct = 5,
  } = scenario;
  const values = [
    movingHours,
    stationaryHours,
    movingCurrentMa,
    stationaryCurrentMa,
    availableCapacityPct,
    startSocPct,
    reserveSocPct,
  ];
  if (!values.every(Number.isFinite)) return null;
  if (
    movingHours < 0 ||
    stationaryHours < 0 ||
    movingHours + stationaryHours !== 24 ||
    movingCurrentMa <= 0 ||
    stationaryCurrentMa <= 0 ||
    availableCapacityPct <= 0 ||
    availableCapacityPct > 100 ||
    startSocPct <= reserveSocPct ||
    startSocPct > 100 ||
    reserveSocPct < 0 ||
    reserveSocPct > 20
  )
    return null;

  const averageCurrentMa =
    (movingCurrentMa * movingHours + stationaryCurrentMa * stationaryHours) / 24;
  const usableCapacityMah =
    1350 * (availableCapacityPct / 100) * ((startSocPct - reserveSocPct) / 100);
  return {
    averageCurrentMa,
    usableCapacityMah,
    runtimeHours: usableCapacityMah / averageCurrentMa,
  };
}
