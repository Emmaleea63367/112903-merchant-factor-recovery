# 商户失去最后一个认证器后的冻结与身份恢复

`lab/` 提供本地资料接口，`data/` 保存各来源的合成记录。运行使用 Linux 和 Node.js 22。资料不含真实客户账户或联系方式。服务器只监听回环地址，默认端口为 4190，可通过 `PORT` 修改。设置 `LAB_PORT` 时优先使用它。`GET /health` 检查资料服务是否已就绪。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm start
```

`npm test` 核对资料接口、合成签名以及适用的身份提供方交互。`GET /sources` 查询可用资料源。`GET /sources/{id}/key` 返回该次服务实例的公开 JWK，`GET /sources/{id}/records` 返回全部登记记录，附加记录编号可查询单条。编号的作用范围是资料源。响应是以数组封装的签认数据，`payload` 是含 `issuer` 的原始 JSON 的 Base64URL 编码，`signature` 是对 `payload` 的 ASCII 字节作的 Ed25519 签名。资料服务不接受写入。给出的时刻使用 UTC，时刻字段按各自来源解释。资料服务重启会更新演练密钥。

开放持有证明的来源列在 `/sources` 的 `actions` 中。`POST /sources/{id}/proof` 接收 `challenge` 和 `context` 两个字符串，返回该演练身份对这两个值的签认。有 `userVerified` 的来源固定返回自身记录的用户验证结论。请求方负责提供本次交互的挑战与上下文。此接口仅用于模拟演练方已有凭据，不接触真实认证器。

## 资料来源

- `directory`。商户登记。`people` 是各联络系统各自可见的账号编号，`person` 是已经人工核验的同一自然人编号。`role` 规定该账号在证明来源的资格。
- `contacts`。联络人证词。`credential` 指证词针对的候选公钥登记，`request` 是本次恢复编号。`account` 由商户管理人员目录识别。
- `shift`。值班复核回执。证明者在值班登记的账号需要同总部自然人登记对照。
- `auth-original`。原认证器登记。`userVerified` 由演练认证器给出，不能由发起恢复请求的浏览者代填。
- `auth-clerk`。独立办事人员登记。
- `auth-replacement`。候选认证器的登记演练报文。
- `auth-other`。另一恢复流程的候选认证器。
- `security`。商户授权的风控通知。遗失报告和确认为失窃分开登记。
- `operations`。商户系统既有会话及操作确认的传入清单。`credential` 记录发出会话所用凭据。`generation` 区分两个来源。`consumedAt` 为空表示确认还未使用，省略表示该记录本身是会话。
