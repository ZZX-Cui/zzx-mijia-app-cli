import { defaultAuthFile, isVaultUnlocked, unlockVault, vaultInfo } from './account.js';

function readSecret(prompt) {
  const input = process.stdin;
  if (!input.isTTY || !process.stderr.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('凭证口令需在交互式终端输入；不要通过命令参数或环境变量传递。');
  }

  return new Promise((resolve, reject) => {
    let value = '';
    const wasRaw = input.isRaw;
    let finished = false;
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      input.off('data', onData);
      input.off('end', onEnd);
      input.setRawMode(wasRaw ?? false);
      input.pause();
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(result);
    };
    const onEnd = () => finish(new Error('读取凭证口令时输入流已关闭。'));
    const onData = chunk => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003') return finish(new Error('已取消口令输入。'));
        if (character === '\r' || character === '\n') {
          if (character === '\n' && value.length === 0) continue;
          return finish(undefined, value);
        }
        if (character === '\u007f' || character === '\b') {
          value = Array.from(value).slice(0, -1).join('');
        } else if (character >= ' ') {
          value += character;
        }
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
    input.once('end', onEnd);
    process.stderr.write(prompt);
  });
}

export async function ensureVaultInTerminal({ authFile = defaultAuthFile(), initializeEmpty = false } = {}) {
  if (isVaultUnlocked(authFile)) {
    await unlockVault('', authFile);
    return true;
  }
  const info = await vaultInfo(authFile);
  if (!info.hasData && !initializeEmpty) return false;
  const setup = info.needsSetup;

  for (let attempt = 0; attempt < 3; attempt++) {
    const passphrase = await readSecret(setup
      ? '设置凭证加密口令（至少 12 个字符）：'
      : '输入凭证解锁口令：');
    if (setup) {
      const confirmation = await readSecret('再次输入口令：');
      if (passphrase !== confirmation) {
        process.stderr.write('两次输入的口令不一致，请重试。\n');
        continue;
      }
    }
    try {
      await unlockVault(passphrase, authFile);
      return true;
    } catch (error) {
      if (setup && ['请设置至少 12 个字符的加密口令。', '口令长度无效。'].includes(error.message)) {
        process.stderr.write(`${error.message}\n`);
        continue;
      }
      if (setup || attempt === 2) throw error;
      process.stderr.write('口令错误或凭证无法解密，请重试。\n');
    }
  }
  throw new Error('无法解锁凭证。');
}
