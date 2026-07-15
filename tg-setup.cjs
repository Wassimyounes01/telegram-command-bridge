#!/usr/bin/env node
'use strict';

/**
 * tg-setup.cjs — one-shot Telegram channel link for the operator.
 * Paste a BotFather token; auto-discovers chat id; merges into .env.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { Bot } = require('grammy');

const paths = null;

const ROOT = __dirname;
const ENV_PATH = path.join(ROOT, '.env');
const CHANNEL_PATH = paths && paths.memory
  ? path.join(paths.memory, 'telegram-channel.json')
  : path.join(ROOT, 'memory', 'telegram-channel.json');
const SOFT_FAIL = paths && paths.memory
  ? path.join(paths.memory, 'soft-failures.jsonl')
  : path.join(ROOT, 'memory', 'soft-failures.jsonl');

const TOKEN_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/;
// 180s was a race against a human finding the right chat -- it timed out on the operator twice. The window
// is a convenience, not a correctness bound: nothing is at risk while we wait for one message.
const WAIT_MS = Number(process.env.TG_SETUP_WAIT_MS || 180_000);
const POLL_MS = 1500;

function redactToken(token) {
  if (!token || typeof token !== 'string') return '(none)';
  const i = token.indexOf(':');
  if (i < 0) return '***';
  return `${token.slice(0, Math.min(i, 9))}:AA…`;
}

function softFail(where, err, extra) {
  try {
    fs.mkdirSync(path.dirname(SOFT_FAIL), { recursive: true });
    const row = {
      ts: new Date().toISOString(),
      where,
      error: err && err.message ? err.message : String(err),
      ...(extra || {}),
    };
    fs.appendFileSync(SOFT_FAIL, JSON.stringify(row) + '\n', 'utf8');
  } catch (e) {
    console.error('[tg-setup] soft-fail write failed:', e.message);
  }
}

function atomicWrite(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, contents, 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    softFail('tg-setup/readJson', err, { file: filePath });
    return null;
  }
}

function mergeEnv(envPath, updates) {
  let existing = '';
  if (fs.existsSync(envPath)) {
    existing = fs.readFileSync(envPath, 'utf8');
  }
  const lines = existing.length ? existing.split(/\r?\n/) : [];
  const keys = Object.keys(updates);
  const seen = new Set();
  const out = [];

  for (const line of lines) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (m && keys.includes(m[1])) {
      out.push(`${m[1]}=${updates[m[1]]}`);
      seen.add(m[1]);
    } else {
      out.push(line);
    }
  }

  while (out.length && out[out.length - 1] === '') out.pop();
  for (const k of keys) {
    if (!seen.has(k)) out.push(`${k}=${updates[k]}`);
  }
  out.push('');
  atomicWrite(envPath, out.join('\n'));
}

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return {};
  const map = {};
  const text = fs.readFileSync(envPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1);
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  return map;
}

function printBotFatherSteps() {
  console.log('');
  console.log('══════════════════════════════════════════════════');
  console.log('  Telegram Command Channel — one-time setup');
  console.log('══════════════════════════════════════════════════');
  console.log('');
  console.log('  1. Open Telegram and search for @BotFather');
  console.log('  2. Send /newbot and follow the prompts');
  console.log('  3. Copy the token BotFather gives you and paste it here');
  console.log('');
}

// EOF-safe: rl.question's callback never fires on EOF, so the old version's Promise never resolved —
// readline closed stdin, the event loop drained, and node exited 0 having configured NOTHING (a silent
// success on failure; the `if (!TOKEN_RE.test(token))` exit-1 below was simply never reached).
// Always resolve: no TTY -> '' immediately; 'close' -> ''; `settled` guards the double-resolve race.
function promptToken() {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      resolve('');
      return;
    }
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve((value || '').trim());
    };
    rl.on('close', () => finish(''));
    rl.question('Paste your BotFather token: ', (answer) => {
      finish(answer);
      rl.close();
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function discoverChat(bot, botUsername) {
  console.log('');
  console.log(
    `Now open Telegram, find @${botUsername}, and send it any message (e.g. hi). Waiting…`
  );
  console.log(`(timeout in ${WAIT_MS / 1000}s)`);
  console.log('');

  const deadline = Date.now() + WAIT_MS;
  let offset = 0;

  try {
    const stale = await bot.api.getUpdates({ timeout: 0, offset: -1 });
    if (Array.isArray(stale) && stale.length > 0) {
      offset = stale[stale.length - 1].update_id + 1;
    }
  } catch (err) {
    softFail('tg-setup/drainUpdates', err);
    console.error('Warning: could not drain prior updates:', err.message);
  }

  while (Date.now() < deadline) {
    let updates;
    try {
      updates = await bot.api.getUpdates({
        offset,
        timeout: 25,
        allowed_updates: ['message'],
      });
    } catch (err) {
      softFail('tg-setup/getUpdates', err);
      console.error('getUpdates error (retrying):', err.message);
      await sleep(POLL_MS);
      continue;
    }

    if (!Array.isArray(updates) || updates.length === 0) {
      await sleep(200);
      continue;
    }

    for (const upd of updates) {
      offset = upd.update_id + 1;
      const msg = upd.message;
      if (!msg || !msg.chat) continue;
      const chatId = msg.chat.id;
      const fromUser =
        (msg.from && (msg.from.username || msg.from.first_name)) || 'unknown';
      return { chatId, fromUser, msg };
    }
  }

  return null;
}

async function main() {
  const relink = process.argv.includes('--relink');
  const envMap = loadEnvFile(ENV_PATH);
  const existing = readJsonSafe(CHANNEL_PATH);
  const existingToken =
    process.env.TELEGRAM_BOT_TOKEN || envMap.TELEGRAM_BOT_TOKEN || '';
  const existingChat =
    process.env.TELEGRAM_CHAT_ID || envMap.TELEGRAM_CHAT_ID || '';

  if (
    !relink &&
    existing &&
    existing.chat_id &&
    existingToken &&
    TOKEN_RE.test(existingToken) &&
    existingChat
  ) {
    console.log('');
    console.log('Telegram channel already linked:');
    console.log(`  bot:      @${existing.bot_username || '?'}`);
    console.log(`  chat_id: ${existing.chat_id}`);
    console.log(`  user:    @${existing.username || '?'}`);
    console.log(`  linked:  ${existing.linked_at || '?'}`);
    console.log('');
    console.log('Re-run with --relink to redo discovery.');
    console.log(`  node tg-setup.cjs --relink`);
    process.exit(0);
  }

  printBotFatherSteps();

  const argvTok = process.argv.slice(2).find((a) => a !== '--relink' && TOKEN_RE.test(a));
  let token =
    argvTok ||
    process.env.TELEGRAM_BOT_TOKEN ||
    envMap.TELEGRAM_BOT_TOKEN ||
    '';

  if (!TOKEN_RE.test(token)) {
    token = await promptToken();
  }

  if (!TOKEN_RE.test(token)) {
    console.error('');
    console.error('INVALID TOKEN SHAPE.');
    console.error(
      'BotFather gave you a token like 123456789:AA... — paste the whole thing'
    );
    console.error(`Got: ${redactToken(token)}`);
    process.exit(1);
  }

  const bot = new Bot(token);
  let me;
  try {
    me = await bot.api.getMe();
  } catch (err) {
    softFail('tg-setup/getMe', err, { token: redactToken(token) });
    console.error('');
    console.error('TOKEN REJECTED by Telegram.');
    console.error(
      'BotFather gave you a token like 123456789:AA... — paste the whole thing'
    );
    console.error(`Tried: ${redactToken(token)}`);
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  const botUsername = me.username || me.first_name || 'bot';
  console.log(`✓ Token OK — bot is @${botUsername}`);

  const found = await discoverChat(bot, botUsername);
  if (!found) {
    console.error('');
    console.error(
      `Timed out after ${Math.round(WAIT_MS / 1000)}s — no message received from you.`
    );
    console.error(
      `Open Telegram, message @${botUsername}, then re-run:`
    );
    console.error('  node tg-setup.cjs --relink');
    process.exit(2);
  }

  const { chatId, fromUser } = found;

  try {
    await bot.api.sendMessage(
      chatId,
      '✅ Bridge connected. This chat is now your command channel.'
    );
  } catch (err) {
    softFail('tg-setup/confirmMessage', err, { chatId });
    console.error('Warning: could not send confirm message:', err.message);
  }

  mergeEnv(ENV_PATH, {
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_CHAT_ID: String(chatId),
  });

  const channel = {
    chat_id: chatId,
    username: fromUser,
    bot_username: botUsername,
    linked_at: new Date().toISOString(),
  };
  atomicWrite(CHANNEL_PATH, JSON.stringify(channel, null, 2) + '\n');

  console.log('');
  console.log('Connected.');
  console.log(`  bot:      @${botUsername}`);
  console.log(`  chat_id: ${chatId}`);
  console.log(`  user:    @${fromUser}`);
  console.log(`  wrote:   .env (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)`);
  console.log(`  wrote:   memory/telegram-channel.json`);
  console.log('');
  console.log('Next: start the daemon');
  console.log('  node tg-watch.cjs');
  console.log('');
}

main().catch((err) => {
  softFail('tg-setup/main', err);
  console.error('FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
