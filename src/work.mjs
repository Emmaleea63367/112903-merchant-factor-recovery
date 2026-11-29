// 交回账号的两种工作范围。
//
// - 登记（enroll）：只准申请人用新密钥再次完成用户验证，交回的是
//   “账号有人持有”的身份，不恢复任何商户管理动作。
// - 恢复（restore）：在两条独立证明、新密钥持有证明与用户验证都成立之后，
//   才恢复原来允许的商户管理动作。
//
// 新认证失败、随后到达的有效冻结指令，或该轮申请被另一把密钥替代时，
// 申请人不能凭已经拿到的恢复邀请取回原高风险权限。

export const WORK_SCOPES = Object.freeze({
  enroll: 'enroll',
  restore: 'restore',
});

export const SAFE_ACTIONS = Object.freeze(['view-own-recovery', 'complete-reenrollment']);

export const RESTORED_ACTIONS = Object.freeze([
  'change-settlement-contact',
  'manage-merchant-profile',
  'approve-own-confirmations',
]);

export class RestoreError extends Error {
  constructor(message, status = 409, details = undefined) {
    super(message);
    this.name = 'RestoreError';
    this.status = status;
    this.details = details;
  }
}

// 依据本轮申请的判定结果，给出两个范围各自还缺什么。
// laterFreeze 是“核对完成之后才到达的冻结指令”，它只挡住恢复，不挡住登记。
export function scopeStatus({
  verification,
  reauthenticated,
  suspended,
  displaced,
  restored,
  laterFreeze,
}) {
  const evidenceMissing = verification?.satisfied === true ? [] : verification?.missing ?? ['恢复核对尚未完成'];
  const reauthMissing = reauthenticated === true ? [] : ['还需要用新密钥完成一次用户验证'];
  const blocked = [];
  if (suspended) blocked.push('已收到有效冻结指令');
  if (displaced) blocked.push('该轮申请已被另一把候选密钥替代');
  if (laterFreeze) blocked.push('核对之后到达了有效的冻结指令，恢复邀请不能用于取回原高风险权限');

  const enrollAllowed =
    verification?.satisfied === true && reauthenticated === true && !displaced && !suspended;
  const restoreAllowed = enrollAllowed && !laterFreeze && !restored?.block;

  return {
    enroll: {
      allowed: enrollAllowed,
      completes: enrollAllowed && reauthenticated === true,
      actions: [...SAFE_ACTIONS],
      missing: [...evidenceMissing, ...reauthMissing, ...(displaced ? ['该轮申请已被另一把候选密钥替代'] : [])],
    },
    restore: {
      allowed: restoreAllowed,
      completes: restoreAllowed,
      actions: restoreAllowed ? [...RESTORED_ACTIONS] : [...SAFE_ACTIONS],
      missing: [...evidenceMissing, ...reauthMissing, ...blocked],
    },
  };
}
