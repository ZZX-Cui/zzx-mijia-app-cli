import Ajv from 'ajv';
import { defaultAuthFile, openAccount, startLogin, finishLogin, status, logout, lockAccount, vaultInfo } from './account.js';
import { closeCredentialPrompt, createCredentialPrompt } from './credential-prompt.js';
import { storageStatus } from './credential-vault.js';
import { deviceTools, deviceSchemas } from './devices.js';
import { sceneTools, sceneSchemas } from './scenes.js';
import { tunnelTools, tunnelSchemas } from './tunnel.js';

function accountSchema(description, properties = {}) {
  return { description, inputSchema: { type: 'object', properties, additionalProperties: false } };
}

const auth = {
  'account.unlock': () => createCredentialPrompt(),
  'account.encryption': args => createCredentialPrompt(args),
  'account.storage': () => storageStatus(defaultAuthFile()),
  'account.lock': () => { closeCredentialPrompt(); return lockAccount(); },
  'account.status': () => status(),
  'account.login.start': () => startLogin(),
  'account.login.finish': args => finishLogin(args),
  'account.logout': () => { closeCredentialPrompt(); return logout(); }
};

export const schemas = {
  'account.unlock': accountSchema('首次在本机选择是否加密。加密后每次解锁有效 12 小时，期间自动复用。'),
  'account.encryption': {
    description: '更改本机凭证保存方式。开启加密或关闭并明文保存，需要在本机操作。',
    inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: false }
  },
  'account.storage': accountSchema('查看凭证保存方式、解锁状态及到期时间。'),
  'account.lock': accountSchema('立即结束本机共享解锁会话，保留加密凭证。明文模式无法锁定。'),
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
  if (name === 'tunnel.discover') {
    if (accountFactory === openAccount && !(await vaultInfo(defaultAuthFile())).hasData) {
      return tunnelTools[name]();
    }
    return tunnelTools[name](await accountFactory());
  }
  if (Object.hasOwn(tunnelTools, name)) return tunnelTools[name](args);
  return actions[name](await accountFactory(), args);
}

export function errorResult(error) {
  const code = error.code || 'ERROR';
  if (code === 'DUPLICATE_SCENE') {
    return { code, message: '家庭中已有同名或相同配置的场景，请用 scene.get 核对。', duplicates: error.duplicates };
  }
  if (code === 'VAULT_LOCKED') {
    return { code, message: '凭证已锁定。MCP 请先调用 account_unlock 并在本机页面输入口令；CLI 请在本机终端重新运行命令。' };
  }
  if (code === 'AUTH_REQUIRED' || code === 'AUTH_EXPIRED') {
    return { code, message: '请使用 login 或 account.login.start 重新扫码授权。' };
  }
  return { code, message: error.message };
}
