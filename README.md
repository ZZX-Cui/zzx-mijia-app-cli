<p align="center">
  <img src="assets/zhizhuangxia-logo.png" alt="智装侠" width="420">
</p>

# zzx-mijia-app-cli

## ZZX·米家APP设备管理+APP自动化远程调试+极客版自动化编写

米家扫码授权后，通过 AI Agent 用自然语言管理家庭设备与云端属性、查看和运行米家 App 场景，创建或排查自动化。家中有兼容中枢时，也可读取和编写极客版自动化规则。

## 一句话交给其他 Agent

> 请克隆 `https://github.com/ZZX-Cui/zzx-mijia-app-cli.git`，阅读项目根目录的 `AGENTS.md`，安装依赖并引导我用米家 App 扫码授权，然后按我的自然语言需求通过 CLI 或 MCP 管理设备、查看或编写米家 App 自动化及极客版规则。

## 开始使用

需要 Node.js 20.11 或以上版本，以及中国大陆区米家账号。在终端运行以下命令，然后用米家 App 扫描二维码并确认授权。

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

支持的设备动作和状态条件以米家云端返回的设备型号能力为准。极客版功能需要家庭中已有兼容且开启极客模式的中枢。账号会话保存在运行工具的电脑上，可用 `node bin/mivibe.js status` 查看授权状态，用 `node bin/mivibe.js logout` 退出。

## 接入 MCP

支持本地 stdio MCP 的 Agent 可在项目目录运行 `node bin/mivibe.js mcp-config`，并将命令输出的配置加入客户端后重新加载。CLI 和 MCP 共用本地账号会话。首次通过 MCP 授权时，让 Agent 调用 `account_login_start` 展示二维码，扫码后调用 `account_login_finish` 完成授权。

## 阅读源码

运行 `node bin/mivibe.js tools` 查看可用工具，运行 `node bin/mivibe.js tools automation.create` 查看创建自动化所需的参数。Agent 调用说明和源码结构见 [AGENTS.md](AGENTS.md)。运行 `npm test` 可使用合成响应离线验证。

项目使用 GPL-3.0-or-later 开源。详见[许可证](LICENSE)和[第三方依赖说明](THIRD_PARTY.md)。

## 智装侠客服

扫码添加企业微信。有设计或产品购买需求，欢迎联系咨询。

<p align="center">
  <img src="assets/customer-service-wecom.jpg" alt="智装侠客服企业微信二维码，可咨询设计与产品购买" width="360">
</p>
