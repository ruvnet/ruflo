/** A dock width the host can take: whole columns, 40 to 400 (the range RUFLO_CONSOLE_COLUMNS and `/ruflo width` accept). */
export const isDockColumns = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 40 && value <= 400
