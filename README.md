# 连锁门店断网时的备用流量、双卡切换和恢复

`data/records.json` 保存用于业务联调的虚构资料，包含营业恢复优先级与地区和共享容量相关记录。各表用稳定标识关联，字段定义见[资料协议](docs/资料协议.md)。

运行环境为 Node.js 22.23.4，只使用 Node.js 标准库。可在项目根目录运行 `npm test`，检查样本字段、引用及随附的联调接口。

在项目根目录运行 `npm run partner` 可启动本地合作方联调服务，默认监听 `127.0.0.1:8090`，可用 `PORT` 修改。`data/partner.json` 记录按 HTTP 方法及路径匹配的响应和独立送达的异步消息。指定路径连续请求时依次返回记录，耗尽后重复最后一条。可用 `node integration/partner.mjs data/partner.json` 指定演练记录。
