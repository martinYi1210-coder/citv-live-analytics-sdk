# citv-live-analytics-sdk

TaskHub 页面访问与在线心跳采集 SDK，当前版本 **1.1.0**。与框架无关，SSR 环境静默跳过。

普通外链脚本只需配置 appid，无需调用 `init()`：

```html
<script
  defer
  src="https://cdn.jsdelivr.net/npm/@citv-cn/citv-live-analytics-sdk@1.1.0/dist/citv-live-analytics-sdk.iife.js"
  data-appid="mantis-56uyhqb"
  data-api-base="https://checker.citv.cn/api/v2"
></script>
```

上述 CDN 地址是 npm **发布后的地址**，本次代码变更尚未发布或验证该 URL。也可将 `dist/citv-live-analytics-sdk.iife.js` 上传至自己的 CDN，并替换 `src`。

- `data-appid` 必填，最多 64 UTF-8 字节，使用后台已配置的应用 ID。
- `data-api-base` 可选，默认 `https://checker.citv.cn/api/v2`。
- `data-debug="true"` 可选，开启控制台调试日志；默认安静运行。

npm 集成保留手动初始化入口：

```ts
import { analytics } from "@citv-cn/citv-live-analytics-sdk"

analytics.init({ appid: "mantis-56uyhqb", debug: false })
// 可选：analytics.destroy() 停止采集、取消请求并移除监听。
```

同一页面重复加载脚本或调用 `init()` 只启动一次，使用首次有效配置。需要更改配置时先调用 `destroy()`，再初始化。销毁后重新初始化视为新的访问。

SDK 首次加载立即、独立发送：

- `POST /analytics/page-views`：包含 `appid`、`event_type: "page_view"`、`page_url`、`visitor_id`、`event_id`、`occurred_at`、`sdk_version`。
- `POST /analytics/heartbeats`：仅包含 `appid`、`page_url`、`visitor_id`，之后约每 30 秒发送。

完整 `location.href` 原样保留，包括 query 顺序、编码、端口和 fragment。超过 2048 UTF-8 字节或非 HTTP(S) 的 URL 跳过采集，不截断。SDK 不发送 `ccid`、`tenant_code`、`hostname` 或 `page_path`，由后端按 appid 和完整 URL 匹配直播间。

`pushState`、`replaceState`、`popstate` 和 `hashchange` 触发 URL 检查，完整 href 变化才产生新 PV，并立即请求新 URL 的心跳。A → B → A 计三次访问。心跳保持一个调度器，在途请求期间的路由变化合并为最新 URL。`pagehide` 停止心跳，`pageshow` 或恢复可见时补发当前心跳；同 URL 的 bfcache 恢复不增加 PV。关闭页面不额外发送心跳。

访客 UUID 使用 `crypto.randomUUID()`，兼容实现使用 `crypto.getRandomValues()`。优先保存在 `localStorage` 的 `taskhub:visitor_id:v1`，失败时依次退回 `sessionStorage` 和页面内存。刷新复用访客 ID，每次访问生成新的事件 ID。标识按源隔离，不支持跨域统一识别；存储降级时多标签页去重能力会下降。若浏览器没有可用的 Web Crypto，初始化静默失败，调试模式输出原因。

请求使用 CORS JSON POST，`credentials: 'omit'`，8 秒超时。仅 `202 + accepted:true` 且响应包含对应的布尔字段 `duplicate` / `tracked` 视为协议成功。`duplicate:true` 和 `tracked:false` 均为正常结果。

PV 网络失败、超时或 5xx 最多额外重试 3 次，每次失败后分别等待 1、3、10 秒，重试始终复用原始事件快照；400 和异常协议响应不自动重试。心跳失败等待下个正常周期，不保存历史心跳队列。SDK 不调用后台在线人数查询接口。

从 1.0.x 升级时，移除 `init` 中的 `ccid`，并确认后端已部署新协议及配置 appid 映射。旧版 3–5 分钟随机延迟与页面隐藏时 Beacon 上报已由新流程替换。

本地验证：

```bash
npm test
```

测试运行实际 IIFE 产物，覆盖自动启动、重复加载、SPA 路由、请求字段、访客持久化与降级、有限重试、异常响应、生命周期与在途心跳合并。公网联调仍需部署后端、配置真实 appid、将测试页面完整 URL 绑定到直播间；在线人数验收需要直播间为 LIVE。
