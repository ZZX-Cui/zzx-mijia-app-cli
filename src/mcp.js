import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRequire } from 'node:module';
import { callTool, errorResult, schemas } from './tools.js';
import { createQrPreview } from './qr-preview.js';

const { version } = createRequire(import.meta.url)('../package.json');
const names = new Map(Object.keys(schemas).map(name => [name.replaceAll('.', '_'), name]));
const text = value => ({ type: 'text', text: JSON.stringify(value) });
const POLL_WAIT_MS = 20_000;
let qrPreview;

/**
 * Xiaomi QR login requires the client to keep long-polling `lp`: the poll both
 * keeps the QR session alive and delivers the phone's "confirm login" result.
 * If `account_login_finish` is only called after the user reports a scan, the
 * server has already discarded the session and the app shows "二维码已过期" or
 * "系统错误 :70036". MCP therefore starts polling as soon as the QR is shown.
 */
export function createLoginMonitor({ poll, now = Date.now, retryMs = 500 } = {}) {
  const pollOnce = poll ?? (() => callTool('account.login.finish', { waitMs: POLL_WAIT_MS }));
  let generation = 0;
  let state = { authenticated: false, status: 'idle', expiresAt: 0, error: null };

  function reset() {
    generation += 1;
    state = { authenticated: false, status: 'idle', expiresAt: 0, error: null };
  }

  function start(expiresAt) {
    const token = ++generation;
    const deadline = new Date(expiresAt).getTime();
    state = { authenticated: false, status: 'pending', expiresAt: deadline, error: null };
    (async () => {
      while (generation === token && !state.authenticated) {
        let failed = false;
        try {
          const result = await pollOnce();
          if (generation !== token) return;
          if (result?.authenticated) {
            state = { ...state, authenticated: true, status: 'authenticated', error: null };
            return;
          }
          state = { ...state, error: null };
        } catch (error) {
          if (generation !== token) return;
          const message = error?.message ?? String(error);
          state = { ...state, error: message };
          failed = true;
          if (error?.details?.reason === 'qr-expired' || /QR authorization expired/i.test(message)) {
            state = { ...state, status: 'expired' };
            return;
          }
        }
        if (now() >= deadline - 1000) {
          state = { ...state, status: 'expired' };
          return;
        }
        if (failed) await new Promise(resolve => setTimeout(resolve, retryMs));
      }
    })();
  }

  return { start, reset, get state() { return state; } };
}

async function closePreview() {
  if (!qrPreview) return;
  const preview = qrPreview;
  qrPreview = undefined;
  await preview.close();
}

function monitorResult(state) {
  return {
    authenticated: state.authenticated,
    status: state.status,
    ...(state.expiresAt ? { expiresAt: new Date(state.expiresAt).toISOString() } : {}),
    ...(state.error ? { error: state.error } : {}),
  };
}

export async function serve() {
  const monitor = createLoginMonitor({
    async poll() {
      const result = await callTool('account.login.finish', { waitMs: POLL_WAIT_MS });
      if (result.authenticated) await closePreview();
      return result;
    }
  });
  const server = new Server({ name: 'mivibechoreo', version }, {
    capabilities: { tools: {} },
    instructions: '根据用户的一句话，先列出家庭和设备，再按设备规格、米家场景卡片或极客中枢能力调用工具。使用 account_login_start 展示扫码图片；服务器会自动在后台持续轮询授权结果，不要等用户扫码后才调用 account_login_finish，该工具只返回当前状态（pending / authenticated / expired）。状态为 expired 时重新调用 account_login_start。如果客户端没有显示图片，引导用户在运行 CloudCLI 的同一台电脑上打开返回的本机预览链接。遇到同名目标先请用户选择。用户要开中枢网关的内网穿透时，直接调用 tunnel_discover，报告数量、IP 和发现来源，告诉用户持有公网链接的人能打开中枢登录页，并等用户明确选择，即使只找到一台。把选中的 IP 传给 tunnel_start，给出公网链接和验证状态。用 tunnel_status 查看链接和 tunnelId，用 tunnel_stop 关闭。'
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(names, ([name, key]) => ({ name, ...schemas[key] }))
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const key = names.get(params.name);
      const args = params.arguments ?? {};
      // While a QR session is being polled, finish is a cheap status read. Polling
      // concurrently would issue a second long-poll against the same `lp`.
      if (key === 'account.login.finish' && monitor.state.status !== 'idle') {
        const current = monitor.state;
        if (current.authenticated) await closePreview();
        return { content: [text(monitorResult(current))] };
      }
      const result = await callTool(key, args);
      if (key === 'account.login.start' && result.pngBase64) {
        await closePreview();
        qrPreview = await createQrPreview(result.pngBase64, result.expiresAt);
        monitor.start(result.expiresAt);
        return { content: [{ type: 'text', text: `请用米家 App 扫描二维码，有效期至 ${result.expiresAt}。如果图片未显示，请在运行 CloudCLI 的同一台电脑上打开：${qrPreview.url}` },
          { type: 'image', mimeType: 'image/png', data: result.pngBase64 }] };
      }
      if (key === 'account.login.start' && result.authenticated) {
        monitor.reset();
        await closePreview();
      }
      if (key === 'account.login.finish' && result.authenticated) await closePreview();
      return { content: [text(result)] };
    } catch (error) {
      return { isError: true, content: [text(errorResult(error))] };
    }
  });
  await server.connect(new StdioServerTransport());
}
