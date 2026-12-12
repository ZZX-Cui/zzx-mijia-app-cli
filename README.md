<p align="center">
  <img src="assets/zhizhuangxia-logo.png" alt="智装侠" width="420">
</p>

# zzx-mijia-app-cli

## ZZX·米家APP设备管理+APP自动化远程调试+极客版自动化编写

米家扫码授权后，通过 AI Agent 用自然语言管理家庭设备与云端属性、查看和运行米家 App 场景，创建或排查自动化。家中有兼容中枢时，也可读取和编写极客版自动化规则。

## 更新内容

### v0.1.2 · 2026-12-12

- 本地米家凭证和待扫码数据改为口令加密保存；CLI 隐藏输入口令，MCP 通过本机页面解锁，并在首次解锁时迁移旧版明文文件。
- 升级 `@eyaeya/xgg-core` 至 3.3.0，修正扫码登录顺序，先启动授权长轮询再展示二维码，并更新依赖锁文件。
- 增加开源项目鸣谢，列出核心依赖及隧道客户端来源。

### v0.1.1 · 2026-12-10

- 中枢内网穿透：优先从米家设备清单读取中枢 MIoT IP 并验证局域网可达性，信息不足时扫描局域网；选择后可创建、查询和关闭 Cloudflare Quick Tunnel。
- 扫码登录改进：MCP 返回 PNG 二维码；客户端不显示图片时，可打开网页查看二维码图片。

## 一句话交给其他 Agent

> 请克隆 `https://github.com/ZZX-Cui/zzx-mijia-app-cli.git`，阅读项目根目录的 `AGENTS.md`，安装依赖，然后按我的自然语言需求通过 CLI 或 MCP 管理米家设备、编写自动化或给中枢开内网穿透。需要操作米家账号时引导我扫码授权。

## 开始使用

需要 Node.js 20.11 或以上版本，以及中国大陆区米家账号。在终端运行以下命令，首次会要求设置至少 12 个字符的凭证加密口令，再用米家 App 扫描二维码并确认授权。口令通过终端隐藏输入，不会显示在屏幕上。

```sh
git clone https://github.com/ZZX-Cui/zzx-mijia-app-cli.git
cd zzx-mijia-app-cli
npm ci
node bin/mivibe.js login
```

授权后，在能访问项目目录的 Agent 中提出需求，例如“每天晚上十点关闭书房风扇”或“温度超过 28 度时打开书房风扇”。Agent 会先查询家庭、设备型号和该设备支持的动作，再根据目标创建规则或控制设备。

| 功能 | 示例 |
| --- | --- |
| 设备管理与云端属性修改 | 把书房风扇调到二档。 |
| 米家 App 自动化远程查看与运行 | 查看“睡前关闭”的自动化配置，然后运行“晚安”场景。 |
| 创建 App 自动化或场景 | 温度超过 28 度时打开书房风扇。 |
| 极客版自动化 | 用极客版中枢每天早上七点打开客厅插座。 |
| 极客版网页内网穿透 | 帮我开一个中枢网关的内网穿透。 |

支持的设备动作和状态条件以米家云端返回的设备型号能力为准。极客版功能需要家庭中已有兼容且开启极客模式的中枢。账号凭证和待扫码数据保存在运行工具的电脑上，以口令加密；口令不会保存。每次启动新的 CLI 进程访问已有凭证时需要输入口令。可用 `node bin/mivibe.js status` 查看授权状态，用 `node bin/mivibe.js logout` 删除本机凭证。

旧版本保存的明文凭证会在首次解锁时迁移为加密文件。忘记加密口令无法恢复旧凭证，需要删除本机凭证并重新扫码授权。加密口令与小米账号密码无关。

加密保护的是锁定状态下的本地凭证文件；CLI 或 MCP 解锁后，程序仍需在内存中使用凭证。它不能防护已控制当前系统的恶意软件，也不能清除旧备份或磁盘快照中的明文副本。

## 接入 MCP

支持本地 stdio MCP 的 Agent 可在项目目录运行 `node bin/mivibe.js mcp-config`，并将命令输出的配置加入客户端后重新加载。MCP 进程启动后，先调用 `account_unlock`，再在运行 MCP 的同一台电脑打开返回的本机页面，输入或设置凭证加密口令；不要把口令发到对话或作为工具参数。解锁后，调用 `account_login_start` 展示 PNG 二维码；客户端不显示图片时，可打开工具返回的二维码预览链接。扫码后调用 `account_login_finish` 完成授权。MCP 进程重启后需要再次解锁。

## 在外网打开极客版网页

在能访问中枢局域网的电脑或 NAS 上运行项目，对 Agent 说「帮我开一个中枢网关的内网穿透」。已登录时，Agent 会从米家设备清单识别中枢、读取 MIoT IP 属性，并检查该 IP 是否在当前局域网且返回极客版页面。账号未登录、属性不可读或 IP 不可达时，会扫描本机直连网段。你选定一台后，它会转发该中枢的 80 端口，检查公网首页，并返回临时 HTTPS 链接。若连接已注册但本机没能打开公网首页，结果会标记为 `public_unverified`，可用 `tunnel.status` 复查。发现和开隧道不需要米家扫码，登录网页仍需极客版登录码。

也可以通过 CLI 操作。`ip` 和 `tunnelId` 用工具返回的值替换。

```sh
node bin/mivibe.js call tunnel.discover '{}'
node bin/mivibe.js call tunnel.start '{"ip":"192.168.1.25"}'
node bin/mivibe.js call tunnel.status '{}'
node bin/mivibe.js call tunnel.stop '{"tunnelId":"tunnel-Ab12Cd"}'
```

局域网扫描最多检查四个直连私有 IPv4 网段。超过 `/24` 的网段只检查本机地址所在的 `/24`。只有返回极客版首页的设备才会列出。如果知道遗漏的中枢 IP，也可指定同一局域网中可访问的地址。

脚本优先使用 PATH 中已有的 `cloudflared`。常见平台缺少客户端时会下载并校验 [Cloudflare 官方版本](https://github.com/cloudflare/cloudflared/releases/tag/2026.12.0)。隧道在后台运行，CLI 或 MCP 退出后仍可访问。持有链接的人可以打开中枢登录页，用完可让 Agent 关闭隧道。主机关机或进程退出后链接失效，再开会分配新地址。参见 [Cloudflare Quick Tunnel 文档](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。

## 阅读源码

运行 `node bin/mivibe.js tools` 查看可用工具，运行 `node bin/mivibe.js tools automation.create` 查看创建自动化所需的参数。Agent 调用说明和源码结构见 [AGENTS.md](AGENTS.md)。运行 `npm test` 可使用合成响应离线验证。

项目使用 GPL-3.0-or-later 开源。详见[许可证](LICENSE)和[第三方依赖说明](THIRD_PARTY.md)。

## 开源鸣谢

感谢以下开源项目及其维护者提供的基础能力：

- [@eyaeya/xgg-core](https://github.com/ZZX-Cui/xiaomi-central-hub-gateway-cli)：提供米家账号认证、MIoT 设备协议和中枢客户端；其[上游归属说明](https://github.com/ZZX-Cui/xiaomi-central-hub-gateway-cli/blob/main/THIRD_PARTY_NOTICES.md)致谢了 Do1e/mijia-api 与 Sammy Svensson/micloud。
- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)：提供 MCP 服务端接入能力。
- [Ajv](https://github.com/ajv-validator/ajv)、[Zod](https://github.com/colinhacks/zod) 和 [node-qrcode](https://github.com/soldair/node-qrcode)：分别用于参数校验、数据结构校验和二维码生成。
- [Cloudflare cloudflared](https://github.com/cloudflare/cloudflared)：提供中枢内网穿透使用的隧道客户端。

npm 依赖的许可证和来源归属详见[第三方依赖说明](THIRD_PARTY.md)。

## 智装侠客服

扫码添加企业微信。有设计或产品购买需求，欢迎联系咨询。

<p align="center">
  <img src="assets/customer-service-wecom.jpg" alt="智装侠客服企业微信二维码，可咨询设计与产品购买" width="360">
</p>
