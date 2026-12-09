import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRequire } from 'node:module';
import { callTool, errorResult, schemas } from './tools.js';

const { version } = createRequire(import.meta.url)('../package.json');
const names = new Map(Object.keys(schemas).map(name => [name.replaceAll('.', '_'), name]));
const text = value => ({ type: 'text', text: JSON.stringify(value) });

export async function serve() {
  const server = new Server({ name: 'mivibechoreo', version }, {
    capabilities: { tools: {} },
    instructions: '根据用户的一句话，先列出家庭和设备，再按设备规格、米家场景卡片或极客中枢能力调用工具。使用 account_login_start 展示扫码图片，使用 account_login_finish 查询授权。遇到同名目标先请用户选择。'
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(names, ([name, key]) => ({ name, ...schemas[key] }))
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const key = names.get(params.name);
      const result = await callTool(key, params.arguments ?? {});
      if (key === 'account.login.start' && result.pngBase64) {
        return { content: [text({ authenticated: false, expiresAt: result.expiresAt }),
          { type: 'image', mimeType: 'image/png', data: result.pngBase64 }] };
      }
      return { content: [text(result)] };
    } catch (error) {
      return { isError: true, content: [text(errorResult(error))] };
    }
  });
  await server.connect(new StdioServerTransport());
}
