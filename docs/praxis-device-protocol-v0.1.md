# Praxis 设备互联协议 / Device Protocol v0.1

## 连接和鉴权 / Connection and authentication

在提供学习服务的电脑上打开 Praxis 桌面应用，进入「设置 → 常规 → 设备互联与配对」，开启互联并生成配对码。手机端需要服务的基地址和六位配对码。配对码是字符串，保留前导零。基地址可来自同一 Wi-Fi 内的 HTTPS 反向代理、Tailscale 或 Cloudflare Tunnel。

On the computer running Praxis Desktop, open Settings → General → Device Pairing, enable pairing, and create a code. The phone needs the service base URL and the six-digit code. Treat the code as a string and preserve leading zeros. The base URL can point to an HTTPS reverse proxy on the same Wi-Fi network, Tailscale, or Cloudflare Tunnel.

桌面监听在回环地址，端口会随启动变化。将转发指向设置卡显示的本机地址，仅转发本规范列出的手机 API。手机使用 HTTPS 或能加密手机到电脑链路的私网，转发需保留请求方法、路径和鉴权头。转发服务不得注入桌面 secret。仅浏览器运行模式不提供设备配对，维持原有共享服务的鉴权行为。

Praxis Desktop listens on loopback with a port that may change on restart. Point forwarding at the local address shown in Settings and expose only the phone APIs in this specification. Use HTTPS or an encrypted private link between the phone and computer. Preserve the request method, path, and authorization header, and never inject the desktop secret at the forwarder. Browser-only deployments retain their shared-server access behavior and do not offer device pairing.

配对成功后，手机将令牌存入系统安全存储。后续请求使用 `Authorization: Bearer <token>`，或在省略 `Authorization` 时使用 `X-Praxis-Device-Token: <token>`。发送 JSON 时使用 `Content-Type: application/json`。凭据只放在规定的请求体或请求头里。

After pairing, save the token in the phone's secure credential store. Send `Authorization: Bearer <token>` on subsequent requests. `X-Praxis-Device-Token: <token>` is accepted if `Authorization` is absent. Set `Content-Type: application/json` for JSON requests. Keep credentials in the specified request body or header.

## 手机端点 / Phone endpoints

| 方法和路径 / Method and path | 请求 / Request | 成功响应 / Successful response |
| --- | --- | --- |
| `POST /api/device-pair/exchange` | `{ "code": "012345", "deviceName": "My phone", "platform": "ios" }` | `200` · `{ deviceId, token, serverName, protocolVersion: "0.1" }` |
| `GET /api/device-pair/ping` | 设备令牌 / Device token | `200` · `{ ok: true, serverName, protocolVersion: "0.1", deviceId, deviceName }` |

兑换请求无需设备令牌。设备名和平台为字符串，去除首尾空白后分别为 1–100 和 1–40 个 UTF-16 代码单元。平台使用自由文本，例如 `ios` 或 `android`。所有时间字段均为 UTC ISO 8601 字符串。设备 ID、令牌和服务名均为不透明字符串。兑换响应是唯一返回明文令牌的时机。成功兑换立即消费配对码。码在 5 分钟后过期，服务端最多保留 5 个有效码，生成第 6 个会使最早的码失效。重启或关闭互联会清空配对码。

Exchange needs no device token. After trimming, `deviceName` and `platform` must have 1–100 and 1–40 UTF-16 code units respectively. Platform is free text, for example `ios` or `android`. Timestamps use UTC ISO 8601 strings. Device IDs, tokens, and server names are opaque strings. The plaintext token appears only in the exchange response. A successful exchange consumes the code. Codes expire after five minutes. Creating a sixth live code invalidates the oldest one. Restarting Praxis or turning pairing off clears pending codes.

## 桌面管理端点 / Desktop management endpoints

下表端点仅限已由桌面应用注入 `X-LearnHarness-Desktop` 的可信窗口。设备令牌无法访问这些端点。

These endpoints require the trusted desktop window's `X-LearnHarness-Desktop` capability. Device tokens cannot access them.

| 方法和路径 / Method and path | 请求 / Request | 成功响应 / Successful response |
| --- | --- | --- |
| `GET /api/device-pair/status` | 无 / None | `200` · `{ enabled, devices, activeCodeCount }` |
| `POST /api/device-pair/settings` | `{ "enabled": true }` 或 / or `{ "enabled": false }` | `200` · `{ enabled }` |
| `POST /api/device-pair/codes` | 无 / None | `200` · `{ code, expiresAt }` |
| `DELETE /api/device-pair/devices/{id}` | 无 / None | `200` · `{ device }` |

`enabled` 为布尔值，默认关闭。`activeCodeCount` 为有效码数量。`devices` 列出设备记录（含已撤销记录），字段为 `{ id, name, platform, createdAt, lastUsedAt?, revokedAt? }`。成功的令牌校验更新 `lastUsedAt`。撤销立即使该令牌无法通过新的请求校验。关闭开关会停用所有设备令牌，重新开启后未撤销的令牌恢复可用。

`enabled` is a boolean and defaults to false. `activeCodeCount` counts live codes. `devices` lists records, including revoked devices, as `{ id, name, platform, createdAt, lastUsedAt?, revokedAt? }`. Each successful token check updates `lastUsedAt`. Revocation prevents the token from authorizing new requests immediately. Turning pairing off suspends all device tokens. Re-enabling pairing restores unrevoked tokens.

## 设备令牌的权限 / Device-token scope

令牌可访问 `/api/health`、`/api/device-pair/ping`，以及下列 API 根路径及其子路径。允许的 HTTP 方法和业务操作由各学习 API 定义，部分操作会写入学习数据或使用电脑上的服务。其余路径拒绝设备令牌，包括密钥、账号、订阅、插件和配对管理接口。

A token grants access to `/api/health`, `/api/device-pair/ping`, and the following API roots and their descendants. Each learning API defines its own methods and operations, which may change learning data or use services configured on the computer. Other paths refuse device credentials, including keys, accounts, subscriptions, plugins, and pairing management.

```text
/api/chats      /api/graph       /api/review
/api/language   /api/plan        /api/today
/api/companion  /api/library     /api/profile
/api/speech
```

`/api/settings/keys*`、`/api/keys*`、`/api/auth*`、`/api/chatgpt*`、`/api/subscriptions*`、`/api/plugins*`、`/api/device-pair/status`、`/api/device-pair/settings`、`/api/device-pair/codes` 和 `/api/device-pair/devices/{id}` 均属于设备令牌权限范围之外。兑换端点独立核验一次性配对码。

Provider keys, authentication, ChatGPT, subscriptions, plugins, and the desktop status, settings, code creation, and revocation endpoints listed above are outside the device-token scope. Exchange independently checks a one-time pairing code.

## HTTP 状态 / HTTP status

配对协议的应用层错误返回 JSON `{ error: string }`，配对响应带 `Cache-Control: no-store`。客户端按状态码处理。

Pairing protocol application errors return JSON `{ error: string }`. Pairing responses carry `Cache-Control: no-store`. Clients should handle errors by status code.

| 状态 / Status | 含义 / Meaning |
| --- | --- |
| `200` | 操作成功 / Success |
| `400` | 请求体不是有效的 JSON 或字段类型、长度无效 / Malformed JSON or invalid field type or length |
| `401` | 兑换码错误、过期、被淘汰或已使用。验通请求的设备令牌缺失、无效或已撤销。 / Incorrect, expired, evicted, or used code. Missing, invalid, or revoked token on ping. |
| `403` | 配对关闭、运行模式不支持、设备令牌权限不足，或学习 API 请求没有通过鉴权 / Pairing disabled or unavailable, operation outside device scope, or learning API request without valid authorization |
| `404` | 指定设备或 API 不存在 / Device or API does not exist |
| `405` | 受保护路由通过鉴权后，HTTP 方法不受支持 / Method unsupported after the request passes the applicable access check |
| `429` | 存在有效码时，60 秒内累计 10 次兑换失败。按 `Retry-After: 60` 等待后再试。 / Ten failed exchanges in 60 seconds while a live code exists. Wait as directed by `Retry-After: 60`. |

收到 `401` 时，手机可提示用户生成新码。收到 `403` 时，先让用户检查桌面是否开启互联及当前路径是否属于手机权限范围。手机通过 `ping` 验证连接和设备身份。

On `401`, the phone can prompt the user to create a fresh code. On `403`, have the user check whether pairing is enabled and whether the route is in the phone's scope. Use `ping` to verify connectivity and device identity.
