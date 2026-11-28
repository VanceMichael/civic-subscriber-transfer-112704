# 备用流量服务 API 与领域规则

服务把门店报障、运维申报/换卡、总部调额、网络方开通结果四个环节连起来。
只用 Node.js 标准库，`npm start` 启动（默认 `127.0.0.1:8080`）。

## 身份与约定

- 所有请求带 `x-actor` 头：`{"role":"store","store":"store-k"}` / `{"role":"ops"}` / `{"role":"hq"}`。
- 角色：`store` 店长（只能看本店）、`ops` 运维（申报、换卡、网络协同、用量回报）、`hq` 总部（全部权限）。
- 写接口支持客户端幂等键 `clientId`；同一身份重复提交返回原申报。
- 统一响应：成功 `{"ok":true,"data":...}`，失败 `{"ok":false,"error":{code,message,details}}`。
- 时间均为 UTC ISO 字符串，容量单位为整数 MB。

## 状态机

连接申报 `request`：`queued → processing → active → recovering`；
旁路状态 `unavailable`（容量低于最小可用量，容量变化自动复活）、`withdrawn`、`expired`。

分配 `allocation`：
`activating → active → stopping → pending_stop → released`；
旁路 `withdrawn` / `rejected` / `expired`。
- `stopping`：停用请求已发出、网络侧尚未确认（仍在计费、仍占额）。
- `pending_stop`：停用已确认，等最终用量；承诺余额继续守住。
- `released`：停用确认且最终用量已到，承诺余额回收；已发生用量永久留在包内。

网络开通记录 `activation`（按运营商编号空间，启用/停用各一条）：
`submitted → accepted → applied`，旁路 `rejected` / `stopped`。
PUT 断线只代表结果未知，记录保留 `submitted`，靠 GET 轮询或异步事件确认真实状态。

## 接口

### 门店：报障与恢复

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| POST | `/outages` | store/ops/hq | 报中断，可带 `outage` 复用轮次、`at` 指定时间 |
| POST | `/outages/:id/restored` | store/ops/hq | 报恢复；不停已确认许可，只发起停用并继续守额 |
| GET | `/stores/:id/outages` | 本店店长/ops/hq | 每轮中断的已确认可用设备、要换的卡、恢复进度 |

### 运维：申报、换卡、网络协同

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| POST | `/connection-requests` | ops/hq | 申报临时连接：`outage,device,purpose,mb?,expectedEndAt?,pool?` |
| GET | `/connection-requests?store=&outage=` | 全部 | 申报列表（处理中/已生效/暂不可开通） |
| POST | `/card-switches` | ops/hq | 双卡设备改用另一运营商：`outage,device,pool` |
| POST | `/network/events` | ops/hq | 网络方异步结果：`{id,state:accepted/applied/rejected,effectiveAt?,usageMb?}` |
| POST | `/network/activations/:id/poll` | ops/hq | GET 轮询某开通编号（PUT 断线后补确认） |
| POST | `/usage` | ops/hq | 用量/更正：`{activation,source,rev,mb,final?}` |

### 总部：台账、调额、资料维护

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| GET | `/hq/ledger` | hq/ops | 按包看已用、在持、排队预占、在途、可重新分配与各桶余量 |
| POST | `/hq/allocations` | hq | 绕过排队直接指定包分配（仍受余额/最小量/预留资格约束） |
| POST | `/hq/allocations/:id/withdraw` | hq | 撤回尚未开通的分配；已生效的拒绝撤回 |
| POST | `/hq/sweep-expired` | ops/hq | 清扫过期望结束时间的申报/分配 |
| POST | `/admin/pools` `/admin/stores` `/admin/devices` | hq | 维护新地区、新门店、新设备和流量包 |

## 核心不变量

1. **包独立核算**：每张卡只消耗它对应运营商的包；包之间不混算。
2. **预留桶**：地区预留只在该区 ≥2 间门店并发中断时，供关键设备使用；其余走共享桶。
3. **竞争次序**：关键设备优先，同类按已受理时间；剩余量低于设备 `minimumMb` 不承诺，返回 `unavailable` 并提示换卡。
4. **守额**：未确认停用、或最终用量未到的承诺量继续占包余额；未知用量不当作 0。
5. **单许可**：一台设备同时只有一份有效连接许可；双卡切换期间网络侧可短暂存在两份开通记录，两份都计费，但许可在新卡 `applied` 时才转移，旧卡不视为已关闭。
6. **迟到结果**：已撤回/过期/释放的开通迟到成功不恢复许可，自动转待停用并追办 stop、查明用量。
7. **轮次隔离**：店长恢复后再断网是新一轮中断，旧轮次的停用回报只结旧账，不影响新许可。
8. **用量更正**：同 `source` 以高 `rev` 全量替换；更正导致超额时冻结该包新分配并给出缺口，其他包仍可申请。

## 环境变量

- `PORT`：HTTP 端口，默认 8080。
- `NETWORK`：运营商联调地址（如 `http://127.0.0.1:8090`）；不设时网络调用保持 `submitted`。
- `NOW`：固定时钟（ISO），便于演练；默认系统时钟。
