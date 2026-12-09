# 第三方依赖

本项目的新增代码使用 GNU General Public License v3.0 或任何更新版本。源代码分发包含 [GPL v3 许可证](LICENSE)。

- 米家云认证、MIoT 设备协议和中枢客户端使用 `@eyaeya/xgg-core`（GPL-3.0-or-later）。上游云协议实现注明了 Do1e/mijia-api 和 Sammy Svensson/micloud 的贡献。[XGG 源码与归属说明](https://github.com/eyaeya/xiaomi-central-hub-gateway-cli/blob/main/THIRD_PARTY_NOTICES.md)
- MCP 通过 `@modelcontextprotocol/sdk`（MIT）提供。[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- 工具参数由 `ajv`（MIT）校验，二维码由 `qrcode`（MIT）生成。[Ajv](https://github.com/ajv-validator/ajv) · [node-qrcode](https://github.com/soldair/node-qrcode)

npm 按 `package-lock.json` 获取依赖，各依赖包附有其各自的许可证。

MCP 使用 Zod 4.6.7。XGG 3.2.2 依赖 Zod 3.x，npm 审计会针对它报告处理超大集合时可能耗尽内存的上游问题。[Zod 安全公告](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
