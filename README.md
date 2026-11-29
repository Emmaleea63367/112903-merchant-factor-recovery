# 商户失去最后一个认证器后的冻结与恢复

`lab/` 提供本地资料接口，`data/` 保存各来源的合成记录，`src/` 是账号恢复服务。
运行使用 Linux 和 Node.js 22。资料不含真实客户账户或联系方式。所有服务只监听
回环地址。资料服务默认端口 4190（`LAB_PORT` 优先，其次 `PORT`）；恢复服务默认
端口 4191（`RECOVERY_PORT` 优先，其次 `PORT`）。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm start              # 资料服务
npm run start:recovery # 账号恢复服务，连接 FEEDS_ORIGIN 或本机 4190
```

`GET /health` 检查服务是否已就绪。设置 `STATE_FILE` 时，恢复服务会把挑战、
持有证明、支持台核对、中止与冻结指令写入该文件，重启后仍可接手未完成的案件。

## 资料服务

`GET /sources` 查询可用资料源。`GET /sources/{id}/key` 返回该次服务实例的公开
JWK，`GET /sources/{id}/records` 返回全部登记记录，附加记录编号可查询单条。
编号的作用范围是资料源。响应是以数组封装的签认数据，`payload` 是含 `issuer`
的原始 JSON 的 Base64URL 编码，`signature` 是对 `payload` 的 ASCII 字节作的
Ed25519 签名。资料服务不接受写入。给出的时刻使用 UTC，时刻字段按各自来源
解释。资料服务重启会更新演练密钥；恢复服务收到验签失败时会重取一次公钥。

开放持有证明的来源列在 `/sources` 的 `actions` 中。`POST /sources/{id}/proof`
接收 `challenge` 和 `context` 两个字符串，返回该演练身份对这两个值的签认。
候选认证器来源还会在签认里带上自身登记编号 `registration` 与 `userVerified`。
此接口仅用于模拟演练方已有凭据，不接触真实认证器。

## 资料来源

- `directory`。商户登记。带 `account` 的是商户账号；`person` 是已经人工核验的
  同一自然人编号。`role` 规定该账号在证明来源的资格（`company-contact` 或
  `duty-lead`）。联络系统里的账号以记录 `id` 出现。
- `contacts`。联络人证词。`credential` 指证词针对的候选公钥登记，`request` 是
  本次恢复编号。`retracts` 指向被撤回的证词，`updates` 指向被替换的旧版本。
- `shift`。值班复核回执。证明者的账号按 `directory` 的 `duty-lead` 资格判断。
- `auth-original`。原认证器登记。`userVerified` 由演练认证器给出，不能由发起
  恢复请求的浏览者代填。
- `auth-clerk`。独立办事人员登记。
- `auth-replacement`。候选认证器的登记演练报文。
- `auth-other`。另一恢复流程的候选认证器。
- `security`。商户授权的风控通知。`lost` 使原凭据立即失效并冻结；`stolen`
  只会让结论更严格。
- `operations`。商户系统既有会话及操作确认。`consumedAt` 为空表示确认还未
  使用，省略表示该记录本身是会话。

## 恢复服务的判定

- **失效**。账号报告遗失后，用原凭据发出的高风险会话、以及用原凭据签过但
  尚未使用的操作确认立即失去效力；已使用的确认只记为已使用。独立身份登录的
  同事只受自己凭据的风险记录影响。
- **持有证明**。挑战由恢复服务发出，业务上下文固定为“恢复编号 + 候选密钥 +
  用途 + 登记编号”。申请者交回演练认证器对它的签认，服务验真后只得到“能控制
  这把新密钥”的结论，不把它当作用户到场。用户验证结论另有记录。
- **两条独立证明**。工商联络（`contacts`）与值班负责人（`shift`）各一条，按
  `directory` 的登记资格与自然人核对。同一自然人跨来源出现也只算一条。
- **逐条核对**。支持台每次只核对一条记录；没核对过的证词不会因为资料源里
  存在就算数。改用另一把密钥或另一轮申请都不会沿用之前的核对。
- **两种交回范围**。`enroll` 只交回账号身份，要求新密钥再次认证；`restore`
  才恢复原来的商户管理动作，要求两条独立证明、持有证明与新认证同时成立。
- **冻结优先**。核对之后到达的有效冻结指令，或随后失败的新认证，使已发出的
  恢复邀请失效；申请人不能凭邀请取回原高风险权限。已确认失窃的原密钥不能
  取消冻结，也不能作为重新开通的证据。
- **一组生效凭据**。重叠的恢复申请各自保留办理经过，但同一账号只激活一组。

## 恢复服务接口

| 方法与路径 | 作用 |
| --- | --- |
| `POST /recoveries` | 开启一轮申请 `{account, credential}` |
| `POST /recoveries/{id}/challenge` | 取挑战 `{purpose}` |
| `POST /recoveries/{id}/possession` | 交回持有证明 `{challenge, proof}` |
| `POST /recoveries/{id}/witnesses` | 支持台核对一条证明 `{source, record}` |
| `POST /recoveries/{id}/evaluate` | 重新评估，返回还缺什么 |
| `POST /recoveries/{id}/reenroll` | 仅登记范围：新密钥再次认证 `{challenge, proof}` |
| `POST /recoveries/{id}/restore` | 完整恢复 |
| `POST /accounts/{id}/withdraw/challenge` | 本人中止前取挑战 |
| `POST /accounts/{id}/withdraw` | 提交中止 `{challenge, proof}` |
| `POST /accounts/{id}/freeze` | 风控冻结指令 `{reason}` |
| `GET /accounts/{id}/recovery` | 可用凭据、未完成/已失效申请、当前可做的事 |
| `GET /accounts/{id}/actions` | 只看当前身份可做的事 |
| `GET /accounts/{id}/operations` | 该账号会话与操作确认的效力 |
| `GET /accounts/{id}/handoff` | 支持台接手：全部办理经过 |

`GET /accounts/{id}/recovery` 里，`usableCredentials` 是确切可用的凭据，
`openRecoveries` 是未完成的申请，`invalidRecoveries` 是已失效或被替代的申请；
每轮都带 `missing`（还差什么证据）、`hardware`（签认覆盖的登记与用户验证）
与 `history`（办理经过）。
