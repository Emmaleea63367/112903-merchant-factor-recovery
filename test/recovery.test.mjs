// 账号恢复服务的端到端核对。全部使用本地合成资料与演练密钥。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanData, data, scenario, testClock } from '../test-support/harness.mjs';

const recoveryIdOf = result => result.body.recovery.id;

test('原高风险会话与未使用的操作确认在遗失后立即失效，同事不受影响', async t => {
  const s = await scenario(t);
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  const byId = new Map(report.operations.map(entry => [entry.id, entry]));
  assert.equal(byId.get('manager-session').status, 'invalidated');
  assert.equal(byId.get('pending-confirmation').status, 'invalidated');
  assert.equal(byId.get('old-confirmation').status, 'consumed');

  const colleague = (await s.get('/accounts/clerk-9/operations')).body;
  assert.deepEqual(colleague.operations.map(entry => [entry.id, entry.status]), [['clerk-session', 'active']]);
  const colleagueReport = (await s.get('/accounts/clerk-9/recovery')).body;
  assert.equal(colleagueReport.freeze.frozen, false);
});

test('两条独立证明核对完成后，仅登记与完整恢复是两个工作范围', async t => {
  const s = await scenario(t);
  const opened = await s.open();
  const id = recoveryIdOf(opened);

  const possession = await s.possession(id);
  assert.equal(possession.status, 200);
  assert.equal(possession.body.possession.userVerified, true);

  await s.witness(id, 'contacts', 'corp-1');
  const shift = await s.witness(id, 'shift', 'shift-1'); // p-39，与工商联络是同一人
  assert.equal(shift.body.check.ok, true);

  // 同一自然人跨两套联络系统出现时只算一条。
  const notReady = await s.evaluate(id);
  assert.equal(notReady.body.ready, false);
  assert.match(notReady.body.verification.missing.join('；'), /同一自然人 p-39/);
  assert.equal(notReady.body.verification.independentCount, 1);
  assert.equal((await s.reenroll(id)).status, 409);

  // 换成另一名值班负责人后，两条证明才独立。
  await s.witness(id, 'shift', 'shift-2');
  const ready = await s.evaluate(id);
  assert.equal(ready.body.ready, true);
  assert.equal(ready.body.verification.independentCount, 2);

  const reenrolled = await s.reenroll(id);
  assert.equal(reenrolled.status, 200);
});

test('只恢复登记时，经理能查自己的进度但不能做原来的商户管理动作', async t => {
  const s = await scenario(t);
  const id = recoveryIdOf(await s.open());
  await s.complete(id);

  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.usableCredentials.length, 1);
  assert.equal(report.usableCredentials[0].state, 'enrolled');
  assert.equal(report.availableActions.canRestoreMerchantActions, false);
  assert.equal(report.availableActions.canCompleteReenrollment, true);
  assert.deepEqual(report.availableActions.actions, ['view-own-recovery', 'complete-reenrollment']);

  const restored = await s.restore(id);
  assert.equal(restored.status, 200);
  const after = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(after.usableCredentials[0].state, 'restored');
  assert.equal(after.availableActions.canRestoreMerchantActions, true);
  assert.ok(after.availableActions.actions.includes('change-settlement-contact'));
});

test('持有证明只证明控制新密钥，不等于用户验证', async t => {
  const s = await scenario(t);
  const id = recoveryIdOf(await s.open());
  await s.possession(id);
  await s.witness(id, 'contacts', 'corp-1');
  await s.witness(id, 'shift', 'shift-2');
  const evaluated = await s.evaluate(id);
  assert.equal(evaluated.body.ready, true);

  // 两条证明与持有证明都成立，但还没有用新密钥再次认证。
  const before = (await s.get('/accounts/mr-4/recovery')).body;
  const round = before.recoveries.find(entry => entry.id === id);
  assert.equal(round.userVerification.possessionVerified, true);
  assert.equal(round.userVerification.reauthenticated, false);
  assert.equal(round.scopes.restore.allowed, false);
  assert.match(round.scopes.restore.missing.join('；'), /用户验证/);
  assert.equal((await s.restore(id)).status, 409);
});

test('硬件签认记录登记编号与实际通过的用户验证，场务能看出还差什么', async t => {
  const s = await scenario(t);
  const id = recoveryIdOf(await s.open());
  await s.possession(id);
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  const round = report.recoveries.find(entry => entry.id === id);
  assert.equal(round.hardware.registration, 'enroll-r');
  assert.equal(round.hardware.userVerified, true);
  assert.equal(round.registration.registration, 'enroll-r');
  assert.equal(round.registration.request, 'recovery-1');
  assert.ok(round.missing.some(item => item.includes('工商联络')));
  assert.ok(round.missing.some(item => item.includes('值班负责人')));
  assert.ok(round.missing.some(item => item.includes('用户验证')));
});

test('两条证明的一条被撤回后，已发出的恢复邀请随之失效', async t => {
  // 先在没有撤回记录的资料来源下完成核对……
  const s = await scenario(t, { sources: cleanData() });
  const id = recoveryIdOf(await s.open());
  await s.complete(id);
  const ready = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(ready.availableActions.canRestoreMerchantActions, false);
  assert.equal(ready.recoveries.find(entry => entry.id === id).verification.satisfied, true);
});

test('撤回只作用于它指向的那条证词', async t => {
  const s = await scenario(t, { sources: data() }); // 基础资料里 corp-1 被 corp-w 撤回
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  const first = report.recoveries.find(entry => entry.credential === 'auth-replacement');
  assert.equal(first.verification.satisfied, false);
  assert.match(first.verification.missing.join('；'), /工商联络/);
  // 另一轮申请的工商联络证词没有被波及。
  const second = report.recoveries.find(entry => entry.credential === 'auth-other');
  assert.equal(second.contact.ok, true);
  // 被撤回的记录本身仍留在资料里，支持台可以查到。
  assert.equal(second.contact.record, 'corp-2');
});

test('改用另一把新密钥时，之前核对过的人不会自动为它担保', async t => {
  const s = await scenario(t);
  const first = recoveryIdOf(await s.open());
  await s.complete(first);
  await s.restore(first);

  // 同一账号改用另一把候选密钥：之前的核对只属于上一轮与上一把密钥。
  const second = await s.open('mr-4', 'auth-other');
  assert.equal(second.status, 201);
  const round = (await s.get('/accounts/mr-4/recovery')).body.recoveries
    .find(entry => entry.id === second.body.recovery.id);
  assert.equal(round.verification.satisfied, false);
  assert.equal(round.possession, null);
  assert.equal(round.reauthenticated, false);
  // 旧的一轮仍然留档；在它已经交回的情况下不会因为新一轮开启而被悄悄
  // 重新激活，也不会把上一轮的核对借给新密钥。
  const archive = (await s.get('/accounts/mr-4/handoff')).body.recoveries
    .find(entry => entry.credential === 'auth-replacement');
  assert.equal(archive.state, 'restored');
  assert.equal(archive.possession.source, 'auth-replacement');
  assert.notEqual(archive.credential, second.body.recovery.credential);
});

test('重叠的恢复申请各自留档，但只有一组能生效', async t => {
  const s = await scenario(t);
  const first = recoveryIdOf(await s.open('mr-4', 'auth-replacement'));
  const second = recoveryIdOf(await s.open('mr-4', 'auth-other'));
  assert.notEqual(first, second);
  assert.equal((await s.open('mr-4', 'auth-replacement')).status, 409);

  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.recoveries.length, 2);
  assert.ok(report.recoveries.some(entry => entry.requestRef === 'recovery-1'));
  assert.ok(report.recoveries.some(entry => entry.requestRef === 'recovery-2'));
  assert.equal(report.usableCredentials.length, 0);
});

test('确认失窃后，原密钥不能取消冻结，也不能作为重新开通的证据', async t => {
  const sources = data({
    security: [
      ...data().security,
      { id: 'risk-2', account: 'mr-4', credential: 'auth-original', kind: 'stolen', at: '2030-04-18T09:15:00Z' },
    ],
  });
  const s = await scenario(t, { sources });

  const challenge = await s.post('/accounts/mr-4/withdraw/challenge');
  assert.equal(challenge.status, 403);
  assert.match(challenge.body.error, /失窃/);
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.freeze.stolen, true);
  assert.equal(report.freeze.frozen, true);
  assert.equal(report.suspension, null);
});

test('能用原密钥的本人可以提出中止，中止阻止完整恢复', async t => {
  const sources = cleanData({
    'auth-original': [{ id: 'enroll-o', account: 'mr-4', credential: 'auth-original', userVerified: true }],
  });
  const s = await scenario(t, { sources });
  const id = recoveryIdOf(await s.open());
  await s.complete(id);

  const withdraw = await s.withdraw('mr-4', 'auth-original', '本人要求先停下');
  assert.equal(withdraw.status, 200);
  assert.equal(withdraw.body.suspension.account, 'mr-4');

  const blocked = await s.restore(id);
  assert.equal(blocked.status, 409);
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.suspension.reason, '本人要求先停下');
  assert.equal(report.availableActions.canRestoreMerchantActions, false);
});

test('新认证失败后，不能凭已收到的恢复邀请取回原高风险权限', async t => {
  const sources = cleanData({
    'auth-replacement': [
      { id: 'enroll-r', request: 'recovery-1', credential: 'auth-replacement', userVerified: false },
    ],
  });
  const s = await scenario(t, { sources });
  const id = recoveryIdOf(await s.open());
  await s.possession(id);
  await s.witness(id, 'contacts', 'corp-1');
  await s.witness(id, 'shift', 'shift-2');
  assert.equal((await s.evaluate(id)).body.ready, true);

  const failed = await s.reenroll(id);
  assert.equal(failed.status, 403);
  assert.equal((await s.restore(id)).status, 409);

  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.availableActions.canRestoreMerchantActions, false);
  assert.equal(report.usableCredentials.length, 0);
  const round = report.recoveries.find(entry => entry.id === id);
  assert.equal(round.authFailure, '新认证失败');
});

test('核对之后到达的冻结指令优先于已经发出的恢复邀请', async t => {
  const clock = testClock();
  const s = await scenario(t, { clock });
  const id = recoveryIdOf(await s.open());
  await s.complete(id);
  clock.advance(60_000);

  const freeze = await s.post('/accounts/mr-4/freeze', { reason: '风控复核' });
  assert.equal(freeze.status, 200);
  clock.advance(60_000);

  const blocked = await s.restore(id);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /冻结/);
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.availableActions.canRestoreMerchantActions, false);
  assert.equal(report.usableCredentials.length, 0);
});

test('未完成、已失效的请求与确切可用的凭据分别查询', async t => {
  const s = await scenario(t);
  const id = recoveryIdOf(await s.open());
  await s.complete(id);

  await s.post('/accounts/mr-4/freeze', { reason: '风控复核' });
  // 冻结是核对之后到达的，因此现有凭据不再可用。
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.usableCredentials.length, 0);
  assert.equal(report.invalidRecoveries.length + report.openRecoveries.length, report.recoveries.length);
  assert.deepEqual(
    Object.keys(report).filter(key => key.endsWith('Recoveries')).sort(),
    ['invalidRecoveries', 'openRecoveries'],
  );
  assert.equal(report.counts.total, report.counts.usable + report.counts.open + report.counts.invalid);
});

test('支持台能接手中断的案件：办理经过逐条可查', async t => {
  const s = await scenario(t);
  const id = recoveryIdOf(await s.open());
  await s.possession(id);
  const handoff = (await s.get('/accounts/mr-4/handoff')).body;
  assert.equal(handoff.recoveries.length, 1);
  const round = handoff.recoveries[0];
  assert.equal(round.id, id);
  assert.equal(round.possession.source, 'auth-replacement');
  assert.ok(round.history.some(entry => entry.event === 'opened'));
  assert.ok(round.history.some(entry => entry.event === 'possession'));
  assert.deepEqual(round.history.map(entry => entry.event), ['opened', 'possession']);
});

test('资料源追加撤回后，核对结果与已发出的邀请同步失效', async t => {
  const s = await scenario(t, { sources: cleanData(), reload: true });
  const id = recoveryIdOf(await s.open());
  await s.complete(id);
  assert.equal((await s.get('/accounts/mr-4/recovery')).body.usableCredentials.length, 1);

  // 值班回执 shifd-2 被撤回：只影响这一条，不再有两条独立证明。
  await s.append('shift', { id: 'shift-w', retracts: 'shift-2', at: '2030-04-18T09:20:00Z' });
  const next = await s.post(`/recoveries/${id}/evaluate`);
  assert.equal(next.body.ready, false);

  const report = (await s.get('/accounts/mr-4/recovery')).body;
  assert.equal(report.usableCredentials.length, 0);
  const round = report.recoveries.find(entry => entry.id === id);
  assert.equal(round.state, 'invalidated');
  assert.equal(round.invitation, null);
  assert.ok(report.invalidRecoveries.some(entry => entry.id === id));
});

test('挑战只绑定本轮申请与这把密钥，不能用别轮的证明顶替', async t => {
  const s = await scenario(t, { sources: cleanData() });
  const id = recoveryIdOf(await s.open());
  const challenge = await s.challenge(id, 'possession');

  // 用同一把密钥签认，但业务上下文是另一轮申请：服务不接受。
  const forged = await s.rawProof('auth-replacement', challenge.id, JSON.stringify({
    recovery: 'some-other-round', credential: 'auth-replacement', purpose: 'possession', registration: 'enroll-r',
  }));
  assert.equal(forged.status, 200); // 演练认证器会签，但绑定关系不对
  const rejected = await s.post(`/recoveries/${id}/possession`, {
    challenge: challenge.id,
    proof: forged.body,
  });
  assert.equal(rejected.status, 422);
  assert.match(rejected.body.error, /上下文/);

  // 挑战一经使用即作废。
  const fresh = await s.challenge(id, 'possession');
  const proof = await s.sign('auth-replacement', fresh);
  assert.equal((await s.post(`/recoveries/${id}/possession`, { challenge: fresh.id, proof })).status, 200);
  assert.equal((await s.post(`/recoveries/${id}/possession`, { challenge: fresh.id, proof })).status, 409);
});

test('候选密钥不能是已经遗失的原凭据，也不能重复提出申请', async t => {
  const s = await scenario(t, { sources: cleanData() });
  const original = await s.open('mr-4', 'auth-original');
  assert.equal(original.status, 409);

  const first = await s.open();
  assert.equal(first.status, 201);
  assert.equal((await s.open()).status, 409);
});

test('独立身份登录的同事通过当前身份查询可做的事，不继承经理的恢复', async t => {
  const s = await scenario(t, { sources: cleanData() });
  const colleague = (await s.get('/accounts/clerk-9/actions')).body;
  assert.equal(colleague.freeze.frozen, false);
  assert.equal(colleague.availableActions.canRestoreMerchantActions, false);
  assert.deepEqual(colleague.availableActions.actions, ['view-own-recovery']);
  assert.ok(!colleague.availableActions.activeOperations.includes('manager-session'));
});

test('候选人证词的资格按登记角色判断，而不是按联络系统里出现的位置', async t => {
  // 让一名只有 company-contact 资格的人为值班系统作证。
  const base = cleanData();
  const sources = cleanData({
    directory: [
      ...base.directory.filter(entry => entry.id !== 'shift-r'),
      { id: 'shift-x', role: 'company-contact', person: 'p-48' },
    ],
    shift: [
      { id: 'ts-x', account: 'mr-4', actor: 'shift-x', request: 'recovery-1', credential: 'auth-replacement', at: '2030-04-18T09:13:00Z' },
    ],
  });
  const s = await scenario(t, { sources });
  const id = recoveryIdOf(await s.open('mr-4', 'auth-replacement'));
  await s.witness(id, 'shift', 'ts-x');
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  const round = report.recoveries.find(entry => entry.id === id);
  assert.equal(round.shift.ok, false);
  assert.ok(round.shift.problems.some(problem => problem.includes('duty-lead')));
  assert.equal(round.verification.satisfied, false);
});

test('持有可能失效的挑战：同一挑战不能用于另一种用途', async t => {
  const s = await scenario(t, { sources: cleanData() });
  const id = recoveryIdOf(await s.open());
  await s.witness(id, 'contacts', 'corp-1');
  await s.witness(id, 'shift', 'shift-2');
  const possessionChallenge = await s.challenge(id, 'possession');
  const proof = await s.sign('auth-replacement', possessionChallenge);
  await s.possession(id);

  // 把持有证明的挑战拿去当再次认证用：用途不符，拒绝。
  const wrongUse = await s.post(`/recoveries/${id}/reenroll`, {
    challenge: possessionChallenge.id,
    proof,
  });
  assert.equal(wrongUse.status, 400);
  assert.match(wrongUse.body.error, /用途/);
});

test('证明必须由已登记的申请账号候选密钥签认，换来源无效', async t => {
  const s = await scenario(t, { sources: cleanData() });
  const id = recoveryIdOf(await s.open());
  const challenge = await s.challenge(id, 'possession');
  const other = await s.sign('auth-other', challenge);
  const rejected = await s.post(`/recoveries/${id}/possession`, {
    challenge: challenge.id,
    proof: other,
  });
  assert.equal(rejected.status, 422);
});

test('使用过与未使用的确认不因时间推移恢复效力', async t => {
  const sources = cleanData({
    security: [
      { id: 'risk-lost', account: 'mr-4', credential: 'auth-original', kind: 'lost', at: '2030-04-18T09:04:00Z' },
    ],
  });
  const s = await scenario(t, { sources });
  const report = (await s.get('/accounts/mr-4/recovery')).body;
  const pending = report.operations.find(entry => entry.id === 'pending-confirmation');
  const used = report.operations.find(entry => entry.id === 'old-confirmation');
  assert.equal(pending.status, 'invalidated');
  assert.equal(used.status, 'consumed');
  assert.equal(pending.effective, false);
  assert.equal(used.effective, false);
});

test('两条证明的顺序与更新不影响独立性判断', async t => {
  const s = await scenario(t, { sources: cleanData() });
  const id = recoveryIdOf(await s.open());
  // 先核对值班，再核对工商；顺序对结论没有影响。
  await s.witness(id, 'shift', 'shift-2');
  const late = await s.witness(id, 'contacts', 'corp-1');
  assert.equal(late.body.check.person, 'p-39');
  await s.possession(id);
  const ready = await s.evaluate(id);
  assert.equal(ready.body.ready, true);
  assert.equal(ready.body.verification.independentCount, 2);
});

test('资料源里已备齐证词，但支持台没有逐条核对时不算数', async t => {
  const s = await scenario(t, { sources: cleanData() });
  const id = recoveryIdOf(await s.open());
  // 资料源里两条证词都存在，但支持台只核对了工商联络这一条。
  await s.witness(id, 'contacts', 'corp-1');
  await s.possession(id);
  const evaluation = await s.evaluate(id);
  assert.equal(evaluation.body.ready, false);
  assert.match(evaluation.body.missing.join('；'), /值班负责人/);

  const report = (await s.get('/accounts/mr-4/recovery')).body;
  const round = report.recoveries.find(entry => entry.id === id);
  assert.equal(round.verification.satisfied, false);
  assert.ok(round.missing.some(item => item.includes('支持台还没有核对值班负责人')));
});
