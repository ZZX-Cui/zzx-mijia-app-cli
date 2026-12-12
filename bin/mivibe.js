#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
import { defaultAuthFile, lockAccount, login, logout, status } from '../src/account.js';
import { storageStatus } from '../src/credential-vault.js';
import { callTool, errorResult, schemas } from '../src/tools.js';
import { ensureVaultInTerminal } from '../src/vault-cli.js';

const help = `miVibeChoreo • 米家 Agent 工具

  mivibe login [--qr-file FILE]     扫码登录
  mivibe encryption [on|off]        查看、开启加密或改为明文保存
  mivibe lock                       立即结束 12 小时解锁会话
  mivibe status | logout            查看状态或退出
  mivibe tools [NAME]               列出工具或查看参数格式
  mivibe call NAME [JSON|-]         调用工具，可从标准输入读取 JSON
  mivibe mcp-config                 生成当前安装目录的 MCP 配置
  mivibe mcp                        启动本地 stdio MCP 服务
  mivibe call tunnel.discover       发现局域网中的米家极客版中枢`;

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function readArgs(raw) {
  if (raw === undefined) return {};
  if (raw === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks).toString('utf8');
  }
  try { return JSON.parse(raw); }
  catch { throw new Error('工具参数必须是有效的 JSON。'); }
}

async function main([command, ...args]) {
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
      console.log(help);
      return;
    case 'login':
      if (args.length === 0) {
        await ensureVaultInTerminal({ initializeEmpty: true });
        return print(await login());
      }
      if (args.length === 2 && args[0] === '--qr-file' && args[1]) {
        await ensureVaultInTerminal({ initializeEmpty: true });
        return print(await login({ qrFile: args[1] }));
      }
      break;
    case 'encryption':
      if (!args.length) return print(await storageStatus(defaultAuthFile()));
      if (args.length === 1 && ['on', 'off'].includes(args[0])) {
        return print(await ensureVaultInTerminal({ initializeEmpty: true, enabled: args[0] === 'on' }));
      }
      break;
    case 'lock':
      if (!args.length) return print(await lockAccount());
      break;
    case 'status':
      if (!args.length) {
        await ensureVaultInTerminal();
        return print(await status());
      }
      break;
    case 'logout':
      if (!args.length) return print(await logout());
      break;
    case 'tools':
      if (!args.length) return print(Object.entries(schemas).map(([name, { description }]) => ({ name, description })));
      if (args.length === 1 && Object.hasOwn(schemas, args[0])) return print(schemas[args[0]]);
      break;
    case 'call':
      if (args.length >= 1 && args.length <= 2) {
        const name = args[0];
        if (!Object.hasOwn(schemas, name)) return print(await callTool(name, await readArgs(args[1])));
        if (name === 'account.unlock' || name === 'account.encryption') {
          const input = await readArgs(args[1]);
          const setting = name === 'account.encryption';
          if (!input || typeof input !== 'object' || Array.isArray(input) ||
              (setting ? typeof input.enabled !== 'boolean' || Object.keys(input).length !== 1 : Object.keys(input).length)) {
            return print(await callTool(name, input));
          }
          return print(await ensureVaultInTerminal({ initializeEmpty: true, enabled: input.enabled }));
        }
        const input = await readArgs(args[1]);
        if (!['account.logout', 'account.lock', 'account.storage', 'tunnel.start', 'tunnel.status', 'tunnel.stop'].includes(name)) {
          await ensureVaultInTerminal({ initializeEmpty: name === 'account.login.start' });
        }
        return print(await callTool(name, input));
      }
      break;
    case 'mcp-config':
      if (!args.length) return print({ mcpServers: { mivibe: {
        command: process.execPath, args: [fileURLToPath(import.meta.url), 'mcp'],
        ...(isAbsolute(process.env.XDG_CONFIG_HOME || '') ? { env: { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } } : {})
      } } });
      break;
    case 'mcp':
      if (!args.length) return (await import('../src/mcp.js')).serve();
      break;
  }
  throw new Error('命令或参数无效，使用 --help 查看用法。');
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(JSON.stringify(errorResult(error)) + '\n');
  process.exitCode = 1;
});
