// 时刻工具。所有时刻都按 UTC 解释，资料里的时刻缺省为该来源所有记录中
// 不晚于该记录的最晚时刻，使记录先后与数组顺序一致。

export function parseInstant(value) {
  const ms = Date.parse(typeof value === 'string' ? value : '');
  return Number.isNaN(ms) ? null : ms;
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

// 资料按其自身顺序解释：没有时刻的记录沿用此前最近一条有时刻的记录。
export function resolveTimes(records) {
  let cursor = null;
  return records.map(record => {
    const explicit = parseInstant(record.at);
    if (explicit !== null) cursor = explicit;
    return cursor;
  });
}

export function latestInstant(records) {
  let latest = null;
  for (const record of records) {
    const at = parseInstant(record.at);
    if (at !== null && (latest === null || at > latest)) latest = at;
  }
  return latest;
}
