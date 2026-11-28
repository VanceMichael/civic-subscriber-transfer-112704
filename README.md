# 连锁门店断网时的备用流量、双卡切换和恢复

`data/records.json` 保存用于业务联调的虚构资料，包含营业恢复优先级与地区和共享容量相关记录。各表用稳定标识关联，字段定义见[资料协议](docs/资料协议.md)。

运行环境为 Node.js 22.23.4，只使用 Node.js 标准库。可在项目根目录运行 `npm test`，检查样本字段、引用及随附的联调接口。

在项目根目录运行 `npm run partner` 可启动本地合作方联调服务，默认监听 `127.0.0.1:8090`，可用 `PORT` 修改。`data/partner.json` 记录按 HTTP 方法及路径匹配的响应和独立送达的异步消息。指定路径连续请求时依次返回记录，耗尽后重复最后一条。可用 `node integration/partner.mjs data/partner.json` 指定演练记录。

## 备用流量服务

`src/` 是连接门店、运维、总部与网络方的 Node.js 服务（仅标准库）：

- `src/store.mjs`：内存状态库，并从 `data/records.json` 装载历史草案、用量与回报基线。
- `src/ledger.mjs`：按运营商包独立核算，拆分地区预留桶与共享桶，给出已用、在持、排队预占、在途和可重新分配量。
- `src/domain.mjs`：中断轮次、申报调度（关键优先/受理时间）、双卡切换、网络迟到结果守卫、用量更正与额度回收。
- `src/network.mjs`：运营商 PUT/GET `/activation/{id}` 契约客户端，断线只保留 `submitted`。
- `src/app.mjs` / `src/main.mjs`：HTTP 路由与装配。

运行：`npm start`（默认 `127.0.0.1:8080`）。对接联调环境时设 `NETWORK=http://127.0.0.1:8090`，可用 `NOW` 固定时钟。接口、角色和状态机见 [API 与领域规则](docs/api.md)。`npm test` 覆盖 21 项资料、领域与 HTTP 联调用例。
