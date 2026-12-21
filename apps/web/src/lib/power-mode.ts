export const powerModeLabel = (mode: string | null | undefined) =>
  ({
    normal_moving: '通常移動',
    stationary: '静止中',
    long_stationary: '長時間静止（GNSS休止）',
    walking: '徒歩（推定）',
    cycling: '自転車（推定）',
    vehicle: '自動車・バイク（推定）',
    high_accuracy: '高精度',
    eco_moving: 'エコ移動',
    low_power: '低電力',
    usb_power: 'USB給電',
    critical_reserve: '電池保護',
    unknown: '未確認',
  })[mode ?? 'unknown'] ??
  mode ??
  '未確認';
