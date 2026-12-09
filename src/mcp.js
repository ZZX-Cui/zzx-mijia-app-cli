import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRequire } from 'node:module';
import { callTool, errorResult, schemas } from './tools.js';
import { createQrPreview } from './qr-preview.js';

const { version } = createRequire(import.meta.url)('../package.json');
const names = new Map(Object.keys(schemas).map(name => [name.replaceAll('.', '_'), name]));
const text = value => ({ type: 'text', text: JSON.stringify(value) });
let qrPreview;

export async function serve() {
  const server = new Server({ name: 'mivibechoreo', version }, {
    capabilities: { tools: {} },
    instructions: '根据用户的一句话，先列出家庭和设备，再按设备规格、米家场景卡片或极客中枢能力调用工具。使用 account_login_start 展示扫码图片；如果客户端没有显示图片，引导用户在运行 CloudCLI 的同一台电脑上打开返回的本机预览链接。使用 account_login_finish 查询授权。遇到同名目标先请用户选择。用户要开中枢网关的内网穿透时，直接调用 tunnel_discover，报告数量、IP 和发现来源，告诉用户持有公网链接的人能打开中枢登录页，并等用户明确选择，即使只找到一台。把选中的 IP 传给 tunnel_start，给出公网链接和验证状态。用 tunnel_status 查看链接和 tunnelId，用 tunnel_stop 关闭。'
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(names, ([name, key]) => ({ name, ...schemas[key] }))
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const key = names.get(params.name);
      const result = await callTool(key, params.arguments ?? {});
      if (key === 'account.login.start' && result.pngBase64) {
        await qrPreview?.close();
        qrPreview = await createQrPreview(result.pngBase64, result.expiresAt);
        return { content: [{ type: 'text', text: `请用米家 App 扫描二维码，有效期至 ${result.expiresAt}。如果图片未显示，请在运行 CloudCLI 的同一台电脑上打开：${qrPreview.url}` },
          { type: 'image', mimeType: 'image/png', data: result.pngBase64 }] };
      }
      if (key === 'account.login.start' && result.authenticated && qrPreview) {
        await qrPreview.close();
        qrPreview = undefined;
      }
      if (key === 'account.login.finish' && result.authenticated && qrPreview) {
        await qrPreview.close();
        qrPreview = undefined;
      }
      return { content: [text(result)] };
    } catch (error) {
      return { isError: true, content: [text(errorResult(error))] };
    }
  });
  await server.connect(new StdioServerTransport());
}
