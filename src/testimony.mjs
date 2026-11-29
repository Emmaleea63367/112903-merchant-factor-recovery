// 证词与回执的“更新 / 撤回”解释。
//
// 来源是追加的：新记录可以更新或撤回此前的证词，而旧记录仍留在资料里。
// 这里把追加的记录折叠成“当前有效”的证词集合，并保留被替换的条目，
// 供支持台查看这一轮申请的证据是怎么变的。
//
// 撤回只影响它指向的那条证词；更新只影响同一证明链上的先前记录。

export function foldTestimony(records) {
  const updates = new Map(); // 被更新或撤回的目标 id -> 施加变化的记录
  const active = [];
  const superseded = [];

  for (const record of records) {
    if (record.retracts || record.updates) {
      const target = record.retracts ?? record.updates;
      updates.set(target, record);
      superseded.push({
        id: record.id,
        kind: record.retracts ? 'retraction' : 'update',
        target,
        at: record.at ?? null,
      });
    }
  }

  for (const record of records) {
    if (record.retracts) continue;
    const change = updates.get(record.id);
    if (change?.retracts) {
      superseded.push({ id: record.id, kind: 'retracted', target: change.id, at: record.at ?? null });
      continue;
    }
    if (change?.updates) {
      // 被新版本取代的旧证词不再参与核对；新版本本身在下面的分支里加入。
      superseded.push({ id: record.id, kind: 'replaced', target: change.id, at: record.at ?? null });
      continue;
    }
    // 更新记录本身如果携带了新证词内容，就作为当前版本参与核对。
    active.push(record);
  }

  return { active, superseded };
}
