import Ajv from 'ajv';
import { openAccount, startLogin, finishLogin, status, logout } from './account.js';
import { createCredentialPrompt } from './credential-prompt.js';
import { deviceTools, deviceSchemas } from './devices.js';
import { sceneTools, sceneSchemas } from './scenes.js';
import { tunnelTools, tunnelSchemas } from './tunnel.js';

function accountSchema(description, properties = {}) {
  return { description, inputSchema: { type: 'object', properties, additionalProperties: false } };
}

const auth = {
  'account.unlock': () => createCredentialPrompt(),
  'account.status': () => status(),
  'account.login.start': () => startLogin(),
  'account.login.finish': args => finishLogin(args),
  'account.logout': () => logout()
};

export const schemas = {
  'account.unlock': accountSchema('在本机设置或输入凭证加密口令；口令不会作为工具参数发送。'),
  'account.status': accountSchema('检查当前米家账号登录状态。'),
  'account.login.start': accountSchema('生成米家 App 授权二维码图片；若客户端不显示图片，提供本机浏览器预览链接。已登录时直接返回状态。'),
  'account.login.finish': accountSchema('用户扫码后查询授权结果。如果仍在等待，可再次调用。', {
    waitMs: { type: 'integer', minimum: 1, maximum: 60000, default: 20000 }
  }),
  'account.logout': accountSchema('清除此工具保存的本地米家会话。'),
  ...deviceSchemas,
  ...sceneSchemas,
  ...tunnelSchemas
};

const actions = { ...deviceTools, ...sceneTools };
const validator = new Ajv({ ownProperties: true });
const validators = new Map(Object.entries(schemas).map(([name, { inputSchema }]) => [name, validator.compile(inputSchema)]));

export async function callTool(name, args = {}, accountFactory = openAccount) {
  const validate = validators.get(name);
  if (!validate) throw new Error('未知工具。使用 tools 查看可用工具。');
  if (!validate(args)) throw new Error(validator.errorsText(validate.errors, { dataVar: '参数' }));
  if (Object.hasOwn(auth, name)) return auth[name](args);
  if (name === 'tunnel.discover') return tunnelTools[name](await accountFactory());
  if (Object.hasOwn(tunnelTools, name)) return tunnelTools[name](args);
  return actions[name](await accountFactory(), args);
}

export function errorResult(error) {
  const code = error.code || 'ERROR';
  if (code === 'VAULT_LOCKED') {
    return { code, message: '凭证已锁定。MCP 请先调用 account_unlock 并在本机页面输入口令；CLI 请在本机终端重新运行命令。' };
  }
  if (code === 'AUTH_REQUIRED' || code === 'AUTH_EXPIRED') {
    return { code, message: '请使用 login 或 account.login.start 重新扫码授权。' };
  }
  return { code, message: error.message };
}
