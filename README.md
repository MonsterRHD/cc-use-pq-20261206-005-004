# 冷链证据网关

设备经过多个接力站时，记录可能在断线后成批补发。网关核验设备签名与区段授权，收齐封签承诺的采样，记录站点见证，并按温湿度和监测间隔判断一张运单能否交接。始发站签发单次放行凭据，目的站核销。区段争议、凭据和核销结果可按运单查询。

## 运行

使用 Node.js 22.23.4 和 npm 10.9.9。运行时依赖 Node 自带的 HTTP、密码学和 SQLite 模块。

```sh
npm test
npm run build
npm run acceptance
npm run split-acceptance
npm start -- --config ./registry.json --database ./ledger.sqlite --port 8080
```

`npm run acceptance` 在环回地址启动服务，临时生成合成运单、站点登录凭据和设备签名密钥，结束后清理数据库。`npm run split-acceptance` 演示整箱在换装站分装为两个子箱、各自后段监测与放行，以及父段晚到争议的处理。日常部署应为服务配置受控的本地 SQLite 目录及限权的文件访问。服务监听 `127.0.0.1`，对外接入时由部署方提供 TLS 终止、连接限额和来源网络控制。服务依赖各站为设备与网关维持可靠时钟，凭据签发和到期使用网关时钟。

## 登记配置

注册表是 UTF-8 JSON，顶层字段为 `version`（当前为 1）、`futureSkewMs`、`maxPermitTtlMs`、`sites`、`devices`、`operators`、`shipments`。所有时间都是 UTC Unix 毫秒。标识符由 1 到 64 个 ASCII 字母、数字、短横线或下划线组成，首字符须是字母或数字。可运行的配置生成示例见 `samples/route.js`。

| 项目 | 字段和含义 |
| --- | --- |
| 站点 | `sites` 每项是一个站点标识符 |
| 设备 | `id` 和 `publicKey`，公钥是无填充 base64url 的 Ed25519 DER SPKI |
| 操作员 | `id`、`site`、`tokenHash`、`capabilities`。`tokenHash` 是 Bearer 凭据原文的十六进制 SHA-256，使用私下分发的高熵凭据 |
| 运单 | `id`、`policy`、`legs`。每段包含 `id`、`deviceId`、`from`、`to`、`startsAt`、`endsAt`，依运输顺序首尾相接 |
| 温控策略 | `minTemperatureMilliC`、`maxTemperatureMilliC`、`minHumidityMilliPct`、`maxHumidityMilliPct`、`maxGapMs`。温度用千分之一摄氏度，湿度用千分之一百分点 |

设备身份绑定公钥。每段到达站须配置 `witness`，始发站须配置 `issue`，最终到达站须配置 `redeem`。运输站点中具有 `inspect` 的操作员可读运单证据。换装站另可配置 `split` 能力办理分装交接。运行账本绑定注册表的内容，重开时允许字段和无序清单重排。SQLite 数据库及设备私钥应由各自的服务账户保管。

## 设备消息

设备提交包含 `statement` 和 `signature` 的对象。签名文本以 `coldchain-gateway:signed-envelope:v1` 加一个换行开头，后续为以下字段顺序的紧凑 JSON：

```
protocol, shipmentId, legId, deviceId, kind, capturedAt, payload
```

`protocol` 为 `coldchain.evidence.v1`。采样的 `kind` 为 `sample`，`payload` 字段顺序为 `seq`、`temperatureMilliC`、`humidityMilliPct`。序号从零开始，最大为 4095，采样时刻允许落在区段端点。封签的 `kind` 为 `seal`，`payload` 字段顺序为 `sampleCount`、`manifest`。封签时刻不得早于区段结束，所声明的 1 到 4096 条采样覆盖从序号零开始的连续区间。

签名在完整 UTF-8 文本上使用 Ed25519，`signature` 是无填充 base64url。消息摘要是同一文本的十六进制 SHA-256。清单摘要取以下文本的 SHA-256：`coldchain-gateway:leg-manifest:v1`、换行、按序号排好的各条采样消息摘要，每条摘要后有一个换行。请求外层 JSON 的空白和对象字段顺序可不同。重复字段、超出范围的值和未知字段会被拒绝。

封签可先于采样抵达。相同消息补发沿用首次接收时间。带有效签名的同槽矛盾、封签遗漏已收采样、封签之后送来声明范围外的采样会形成首个可核验的区段争议，并关闭该区段的后续新收件。无效签名或设备越权无法修改区段状态。只有清单匹配后才评估温湿度和时间完整性，采样时刻须按序号非递减，起讫两端也计算在监测间隔内。

## HTTP 接口

所有写入接口接收最多 8 KiB 的 UTF-8 `application/json`。操作员请求使用 `Authorization: Bearer …`。下表中的 `S`、`L`、`P`、`D` 分别为运单、区段、凭据标识符和消息摘要。

| 操作 | 路径 | 内容或权限 |
| --- | --- | --- |
| POST | `/v1/messages` | 签名消息。首次保存返回 201，确认已有消息返回 200，首次保存矛盾并暂扣返回 202，关闭后收到其他新消息返回 409 |
| POST | `/v1/shipments/S/legs/L/review` | 到达站见证，提供 `requestId`、`sealDigest`、`decision`（`approve` 或 `hold`）和 `note`。暂扣见证须说明理由 |
| POST | `/v1/shipments/S/permits` | 始发站申请签发，提供 `requestId` 和 `ttlMs`，最短 1000 毫秒 |
| POST | `/v1/shipments/S/permits/P/redeem` | 目的站核销，提供 `requestId` |
| GET | `/v1/shipments/S` | 运单状态、当前区段缺口和阻塞原因 |
| GET | `/v1/shipments/S/permits/P` | 凭据现状、签发时的固定依据及实际核销回执 |
| GET | `/v1/shipments/S/legs/L/evidence` | 按槽位读取区段原始签名证据。封签占槽位 -1 |
| GET | `/v1/shipments/S/legs/L/evidence/D` | 按消息摘要查询原始证据，包括导致暂扣的首个矛盾消息 |
| GET | `/v1/shipments/S/audit` | 按事件 ID 读取操作审计 |

见证必须绑定区段已核验的封签，且一旦登记便固定。正向见证只证明现场核验，温控或缺测违规仍会阻止整车签发。每个运单限一张可使用的凭据，凭据到期可重新申请，同一张凭据从到期时刻起无法核销。成功核销后该运单交接结束。见证、签发和核销的首次成功返回 201，同一操作员用相同请求重试返回 200。签发的重试读出原凭据的当前状态，核销的重试读出原回执。

签发时的依据包含各段封签摘要、序号清单承诺、温控结论、见证及适用策略。之后出现可核验的争议会撤销尚未核销的凭据。若交接已完成，运单保留原来核销并另记争议。分页接口接受开区间起点 `after` 和页大小 `limit`，分别返回区段槽位或审计事件 ID 类型的 `nextCursor`。在收件尚未关闭的区段，较低槽位可能在翻页后补到，需要从头重新读取或等封签核验后读取完整清单。

## 换装站分装交接

整箱运单的目的地可以是换装（分拨）站。到站后货物分装给两个或更多接收站时，由具备 `split` 能力的换装站操作员在网关内办理分装，保证同一批实物不会变成两份可兑现承诺。子箱是账本内派生的运单，标识符为 `计划ID--子箱ID`，无需在注册表里预登记。

办理顺序与状态：

1. **登记分装准备** `POST /v1/shipments/S/splits`，提交 `requestId`、`planId`、父箱全部实物单元 `units` 与每个子箱的 `id`、`destination`、`units`、后段 `legs`（新探头、新到达站、连续观测窗）。网关校验各子箱单元互不相交、并集恰好等于整箱单元，且首段从换装站出发、不早于父箱到达。计划状态为 `prepared`。
2. **分装见证** 每个子箱分别由换装站 `witness` 提交见证，必须引用父箱末段已核验的同一封签摘要，并记录该子箱对应的实物单元；两个计划可由不同操作员补见证。见证固定不可改，暂扣须说明理由。
3. **分装生效** `POST .../splits/P/effect`，要求父箱各段证据完整可核验、每个子箱都有批准见证、且父箱尚未核销。生效是一次 SQLite 事务：父箱尚未使用的活动凭据立即撤销，此后父箱不能再签发或核销整箱凭据。
4. **子箱后段** 子箱探头沿用同一签名消息协议（`shipmentId` 为派生运单），各自的到达站提交各自的区段见证。
5. **子箱放行** 换装站对子箱签发凭据，子箱到达站核销。子箱证明体包含三部分：按原签名主体核验的父箱共同前段、换装站对该子箱实物范围的见证、仅属于该子箱设备与到达站的后段证据。

防双花与争议规则：

- 父箱一旦有效核销，分装登记和生效都被拒绝；分装一旦生效，父箱那张未使用的单据既不能核销也不能重新签发。两侧并发办理由 `BEGIN IMMEDIATE` 事务与唯一索引裁决，只有一方成功。
- 父箱共同前段出现可核验争议时，所有尚未核销的相关子箱凭据被撤销（审计原因为 `shared_prefix_dispute`）；已核销的交接保留并另记争议。
- 只发生在一个子箱后段的争议只撤销该子箱的凭据，另一条分装路线不受影响、可继续放行。
- 登记、见证、生效、废弃、签发和核销都支持按 `requestId` 幂等重放，全过程写入父箱审计，重启后可凭原请求确认结果。
- `prepared` 计划可由换装站 `abandon` 后用新的 `planId` 重新登记；`effected` 计划不可废弃。

| 操作 | 路径 | 权限 |
| --- | --- | --- |
| POST | `/v1/shipments/S/splits` | 换装站 `split` |
| GET | `/v1/shipments/S/splits/P` | 路由各站 `inspect`（含子箱到达站） |
| POST | `/v1/shipments/S/splits/P/boxes/B/witness` | 换装站 `witness` |
| POST | `/v1/shipments/S/splits/P/effect` `/abandon` | 换装站 `split` |
| POST | `/v1/shipments/S/splits/P/boxes/B/legs/L/review` | 子区段到达站 `witness` |
| POST | `/v1/shipments/S/splits/P/boxes/B/permits` | 换装站 `split` |
| POST | `/v1/shipments/S/splits/P/boxes/B/permits/Q/redeem` | 子箱到达站 `redeem` |
| GET | `/v1/shipments/S/splits/P/boxes/B/permits/Q` | 路由各站 `inspect` |
| GET | `.../boxes/B/legs/L/evidence[/D]` | 路由各站 `inspect` |

`GET .../splits/P` 返回计划状态、每个子箱的实物单元与见证、后段各区段缺口与阻塞原因、最新子箱凭据及核销回执，接收人员据此判断当前能领什么。

## 模块

`src/wire` 负责消息格式和设备、站点身份范围。 `src/chain` 负责区段拼接、争议、温控判断和见证。 `src/release` 负责签发、证明和核销。 `src/split` 负责分装计划、换装见证、子箱区段授权、子箱凭据与共同前段争议联动，以及分装凭据的离线复核。 `src/local` 管理 HTTP 与 SQLite 持久化。一项造成凭据撤销的来件和相关审计在同一 SQLite 事务中保存，重启后可以凭原请求重新确认操作结果。

## 离线复核

按凭据查询结果摘取 `permit` 和 `proof`，将各区段的原始证据页中的 `evidence` 数组按区段标识符归集到同一对象的 `evidence` 字段。使用签发时的可信注册表运行以下命令。

```sh
npm start -- --config ./registry.json --verify ./audit-bundle.json
```

复核程序验证原始设备签名、采样序号、清单、温控结论和已登记的见证身份，并重算签发依据摘要。签发和见证记录来自可信网关导出，摘要用于交叉复核内容。凭据当前是否可使用、是否已核销及是否存在之后到达的争议，由在线网关确认。

分装子箱凭据的离线复核额外需要在线网关使用的同一账本，以核对分装计划、实物单元划分和换装站见证：

```sh
npm start -- --config ./registry.json --database ./ledger.sqlite --verify-split ./split-bundle.json
```

复核包的 `prefixEvidence` 按父箱区段归集、`subEvidence` 按子箱区段归集。程序重新验证两类证据上的设备签名，重算共同前段与子箱后段的温控结论，核对子箱证明体中的实物单元与账本登记的划分一致，并确认换装见证引用的是父箱末段封签。
