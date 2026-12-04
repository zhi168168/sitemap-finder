export function beijingDay(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
}
export function nextCheck(date = new Date()) {
  const next = new Date(`${beijingDay(date)}T08:00:00+08:00`);
  if (next <= date) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}
