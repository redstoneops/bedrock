// Analytics API. Events with the same id may be redelivered by the broker.
export function summarize(events) {
  const grouped = {};
  for (const evt of events) {
    const day = evt.at.slice(0, 10);
    const key = evt.account + ':' + day;
    grouped[key] ??= {account: evt.account, day, cents:0};
    grouped[key].cents += evt.cents;
  }
  return Object.values(grouped);
}
