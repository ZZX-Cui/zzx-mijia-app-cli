# 米家 Agent 入口

用户用自然语言描述目标，你负责在这个目录调用工具。首次运行 `npm ci`。终端扫码用 `node bin/mivibe.js login`（命令会自行循环等待授权）。通过 MCP 时使用 `account_login_start` 展示 PNG 二维码；MCP 会立即在后台持续轮询小米的登录长轮询接口，既维持二维码会话，也接收手机端的确认结果，**不要等用户回复「已扫码」后才调用** `account_login_finish`，它现在只返回当前状态（`pending`、`authenticated` 或 `expired`）。如果客户端不显示图片，引导用户在运行 CloudCLI 的同一台电脑上打开返回的本机预览链接。二维码约 120 秒后过期，状态为 `expired` 时重新调用 `account_login_start`。若米家 App 提示「二维码已过期」或「系统错误 :70036」，说明二维码会话没有被持续轮询，重新生成二维码后再扫。

## 发现和调用

```sh
node bin/mivibe.js tools
node bin/mivibe.js tools automation.create
node bin/mivibe.js call home.list '{}'
```

`tools <名称>` 输出当前版本的 JSON Schema。用 `call <名称> '<JSON>'` 执行，或用 `call <名称> -` 从标准输入传入 JSON。MCP 的 `tools/list` 提供相同的描述与参数，工具名里的点对应下划线。

| 用户想做什么 | 如何找到所需的输入 |
| --- | --- |
| 控制设备、改属性或改名 | 从 `home.list`、`device.list` 找到家庭、房间和设备。读 `device.spec` 取得服务、属性和动作编号、取值及权限，再选用 `device.get`、`device.set`、`device.action` 或 `device.rename`。 |
| 编写手动场景或 App 自动化 | 用 `scene.cards` 读取设备的动作、触发和状态条件卡片。`scene.create` 创建手动场景。`automation.create` 支持定时、事件、数值阈值、组合条件、否则动作与生效时段。动作也可以引用同一家庭的手动场景。`scene.list` 可查 ID，`scene.get` 读取规则，`scene.run` 执行手动场景。 |
| 编写极客版规则 | 从同一家庭选择兼容中枢。`geek.list`、`geek.get` 读取规则，`geek.create` 编写定时属性规则，`geek.graph.create` 接受原生规则图。参数以各工具的 schema 为准。 |
| 给中枢开内网穿透 | 先调用 `tunnel.discover`。已登录时会从米家设备清单找中枢并读取 MIoT IP，然后验证局域网连通性；未登录或 IP 不可验证时扫描局域网。如果 `limited` 为真，说明检查范围以 `networks` 为准。列出中枢数量、IP 和 `source`，告诉用户持有公网链接的人能打开中枢登录页。即使只有一台也等用户选择。选定后调用 `tunnel.start`，把返回的 `url` 给用户。如果 `status` 是 `public_unverified`，说明隧道已连接 Cloudflare，本机尚未验证公网首页。使用 `tunnel.status` 检查，使用 `tunnel.stop` 按 `tunnelId` 关闭。MCP 对应 `tunnel_discover`、`tunnel_start`、`tunnel_status`、`tunnel_stop`。 |

例如「每天晚上十点关闭书房风扇」对应 `automation.create`。先按房间定位风扇，从 `scene.cards` 选择关闭动作，把真实 `did` 和 `cardId` 填进 `actions`。定时触发参数为 `{"type":"daily","at":"22:00"}`。发现同名设备时，通过房间或家庭消除歧义。若收到写入结果未知的回执，先读取场景、规则或设备状态，避免重复写入。

## 复刻

`src/account.js` 管理扫码会话。`src/devices.js`、`src/scenes.js`、`src/geek.js` 和 `src/tunnel.js` 实现工具。`src/tools.js` 将参数校验和调用逻辑提供给 CLI 和 MCP。新的工具同时导出描述、输入 schema 和实现，两个入口就能从同一份定义发现它。

运行 `npm test` 查看从发现设备、选择卡片到生成请求的离线用例。测试使用临时会话与合成响应，可在没有米家账号和中枢时运行。
