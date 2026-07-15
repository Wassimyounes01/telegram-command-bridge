#!/usr/bin/env node
'use strict';

/**
 * tg-daemon.cjs — Telegram ↔ file-bridge (mirrors the daemon contract).
 * INBOUND  → memory/inbox.jsonl
 * OUTBOUND ← memory/outbox.jsonl
 */

const fs = require('fs');
const path = require('path');
const { Bot, InputFile } = require('grammy');

const paths = null;

const ROOT = __dirname;
const MEMORY = path.join(ROOT, 'memory');

const ENV_PATH = path.join(ROOT, '.env');
const INBOX = path.join(MEMORY, 'inbox.jsonl');
const OUTBOX = path.join(MEMORY, 'outbox.jsonl');
const SENT = path.join(MEMORY, 'sent.jsonl');
const CURSOR = path.join(MEMORY, 'tg-handled-cursor.json');
const HEARTBEAT = path.join(MEMORY, 'tg-daemon-heartbeat.json');
const CHANNEL = path.join(MEMORY, 'telegram-channel.json');
const MEDIA_DIR = path.join(MEMORY, 'inbox-media');
const SOFT_FAIL = path.join(MEMORY, 'soft-failures.jsonl');

const TG_TEXT_CAP = 4096;
const OUTBOX_POLL_MS = 800;
const HEARTBEAT_MS = 10_000;

function loadEnvFile(envPath) {
  const map = {};
  if (!fs.existsSync(envPath)) return map;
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
    console.error('[tg-daemon] soft-fail write failed:', e.message);
  }
}

function atomicWrite(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, contents, 'utf8');
  fs.renameSync(tmp, filePath);
}

function appendJsonl(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n', 'utf8');
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    softFail('tg-daemon/readJson', err, { file: filePath });
    return fallback;
  }
}

function logMsg(direction, type, bytes) {
  console.log(
    `[tg] ${direction} type=${type} bytes=${bytes} ts=${new Date().toISOString()}`
  );
}

function ensureDirs() {
  fs.mkdirSync(MEMORY, { recursive: true });
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  for (const f of [INBOX, OUTBOX, SENT, SOFT_FAIL]) {
    if (!fs.existsSync(f)) fs.writeFileSync(f, '', 'utf8');
  }
}

function resolveConfig() {
  const envMap = loadEnvFile(ENV_PATH);
  const token =
    process.env.TELEGRAM_BOT_TOKEN || envMap.TELEGRAM_BOT_TOKEN || '';
  let chatId =
    process.env.TELEGRAM_CHAT_ID || envMap.TELEGRAM_CHAT_ID || '';
  const channel = readJsonSafe(CHANNEL, null);
  if (!chatId && channel && channel.chat_id != null) {
    chatId = String(channel.chat_id);
  }
  return { token, chatId: chatId ? Number(chatId) : null, channel };
}

let lastConnectedTs = null;
const startedAt = new Date().toISOString();

function writeHeartbeat(connected) {
  if (connected) lastConnectedTs = new Date().toISOString();
  const hb = {
    ts: new Date().toISOString(),
    pid: process.pid,
    connected: !!connected,
    last_connected_ts: lastConnectedTs,
    started_at: startedAt,
  };
  try {
    atomicWrite(HEARTBEAT, JSON.stringify(hb, null, 2) + '\n');
  } catch (err) {
    softFail('tg-daemon/heartbeat', err);
  }
}

function loadCursor() {
  const c = readJsonSafe(CURSOR, { offset: 0, last_id: null });
  return {
    offset: typeof c.offset === 'number' && c.offset >= 0 ? c.offset : 0,
    last_id: c.last_id || null,
  };
}

function saveCursor(cursor) {
  atomicWrite(CURSOR, JSON.stringify(cursor, null, 2) + '\n');
}

/**
 * Split text into ≤4096 chunks on newline boundaries; never truncate.
 * If a single line exceeds the cap, hard-split that line.
 */
function splitTelegramText(text) {
  const s = text == null ? '' : String(text);
  if (s.length <= TG_TEXT_CAP) return [s];

  const parts = [];
  let remaining = s;

  while (remaining.length > TG_TEXT_CAP) {
    let chunk = remaining.slice(0, TG_TEXT_CAP);
    const nl = chunk.lastIndexOf('\n');
    if (nl > 0) {
      chunk = chunk.slice(0, nl + 1);
    }
    if (chunk.length === 0) {
      chunk = remaining.slice(0, TG_TEXT_CAP);
    }
    parts.push(chunk);
    remaining = remaining.slice(chunk.length);
  }
  if (remaining.length > 0 || parts.length === 0) parts.push(remaining);
  return parts;
}

function httpsGetBuffer(url) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          httpsGetBuffer(res.headers.location).then(resolve, reject);
          res.resume();
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`file download HTTP ${res.statusCode}`));
          res.resume();
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

async function downloadTelegramFile(bot, token, fileId, destBase) {
  const file = await bot.api.getFile(fileId);
  if (!file.file_path) {
    throw new Error('getFile returned no file_path');
  }
  const ext = path.extname(file.file_path) || '';
  const dest = destBase + (ext || '');
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  const buf = await httpsGetBuffer(url);
  fs.writeFileSync(dest, buf);
  return { dest, bytes: buf.length, mime: null };
}

function mediaTypeOf(msg) {
  if (msg.photo && Array.isArray(msg.photo) && msg.photo.length > 0) return 'image';
  if (msg.document) return 'document';
  if (msg.voice) return 'voice';
  if (msg.audio) return 'audio';
  if (msg.video) return 'video';
  if (msg.sticker) return 'sticker';
  return null;
}

function pickFileId(msg, type) {
  if (type === 'image') {
    const photos = msg.photo;
    return photos[photos.length - 1].file_id;
  }
  if (type === 'document') return msg.document.file_id;
  if (type === 'voice') return msg.voice.file_id;
  if (type === 'audio') return msg.audio.file_id;
  if (type === 'video') return msg.video.file_id;
  if (type === 'sticker') return msg.sticker.file_id;
  return null;
}

async function handleInbound(bot, token, ctx, chatId) {
  const msg = ctx.message;
  if (!msg) return;
  if (Number(msg.chat.id) !== Number(chatId)) {
    logMsg('in-ignore', 'foreign', 0);
    return;
  }

  const from =
    (msg.from && (msg.from.username || msg.from.first_name)) ||
    String(msg.chat.id);
  const ts = new Date().toISOString();
  const caption = msg.caption || '';
  const mtype = mediaTypeOf(msg);

  if (mtype) {
    const fileId = pickFileId(msg, mtype);
    const stamp = Date.now();
    const base = path.join(MEDIA_DIR, `tg-${stamp}-${mtype}`);
    try {
      const { dest, bytes } = await downloadTelegramFile(bot, token, fileId, base);
      const row = {
        ts,
        from,
        type: mtype,
        media_path: dest,
        caption: caption || undefined,
        channel: 'telegram',
      };
      if (!row.caption) delete row.caption;
      appendJsonl(INBOX, row);
      logMsg('in', mtype, bytes);
    } catch (err) {
      softFail('tg-daemon/mediaDownload', err, { type: mtype });
      const row = {
        ts,
        from,
        type: mtype,
        media_error: err.message || String(err),
        caption: caption || undefined,
        channel: 'telegram',
      };
      if (!row.caption) delete row.caption;
      appendJsonl(INBOX, row);
      logMsg('in', `${mtype}-error`, 0);
      console.error('[tg] media download failed:', err.message);
    }
    return;
  }

  const text = msg.text || msg.caption || '';
  // channel:'telegram' is LOAD-BEARING, not decoration: other consumers of the shared inbox watch this same shared
  // inbox and skip rows stamped 'telegram' (tg-agent owns those). Without the stamp, another consumer's
  // fixed-ack answers the operator's Telegram messages and beats the real agent by ~30s. Measured 18:22.
  appendJsonl(INBOX, { ts, from, text, channel: 'telegram' });
  logMsg('in', 'text', Buffer.byteLength(text, 'utf8'));
}

function readOutboxRows() {
  if (!fs.existsSync(OUTBOX)) return [];
  const raw = fs.readFileSync(OUTBOX, 'utf8');
  if (!raw.trim()) return [];
  const rows = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      rows.push({ index: i, line, obj: JSON.parse(line) });
    } catch (err) {
      softFail('tg-daemon/outboxParse', err, { line: i });
    }
  }
  return rows;
}

/** Load every id ever appended to the SENT log (dedupe truth after cursor reset). */
function loadSentIdSet() {
  const ids = new Set();
  if (!fs.existsSync(SENT)) return ids;
  let raw;
  try {
    raw = fs.readFileSync(SENT, 'utf8');
  } catch (err) {
    softFail('tg-daemon/sentRead', err);
    return ids;
  }
  if (!raw.trim()) return ids;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && obj.id != null) ids.add(String(obj.id));
    } catch (err) {
      softFail('tg-daemon/sentParse', err, { line: i });
    }
  }
  return ids;
}

/**
 * Dedupe by row id via SENT log first; cursor.last_id alone is insufficient after a
 * truncate/reset (many prior ids may already have been delivered).
 */
function rowAlreadySent(obj, cursor, sentIds) {
  if (obj && obj.id != null) {
    const id = String(obj.id);
    if (sentIds && sentIds.has(id)) return true;
    if (cursor.last_id != null && id === String(cursor.last_id)) return true;
  }
  if (obj && obj._tg_sent === true) return true;
  return false;
}

let _outboundSending = false;
const POISON_MAX = 5;
const _sendAttempts = new Map(); // row key -> consecutive failed send attempts (head-of-line poison guard)
async function sendOutbound(bot, chatId) {
  // Reentrancy guard: the 800ms interval must not start a second send while a multi-chunk or media send
  // (each an await) is in flight — the in-flight row is not yet in SENT/cursor, so it would be re-sent,
  // delivering the operator the same message 2-N times. A slow send simply delays the next tick instead.
  if (_outboundSending) return;
  _outboundSending = true;
  try {
  let cursor = loadCursor();
  const rows = readOutboxRows();
  if (rows.length === 0) return;

  // Line-index into an externally truncated/rewritten outbox is unsound: after a wipe,
  // offset can sit past EOF while new rows restart at index 0 and are skipped forever.
  // Detect must ACT — reset to 0, then rely on id + SENT-log dedupe (not last_id alone).
  // Compare offset against the RAW line index (offset is advanced as rawIndex+1), NOT rows.length
  // (parsed-row count): a single malformed/blank line mid-file would otherwise fake a strand every
  // 800ms tick and re-send id-less rows forever.
  const maxLinePlus1 = rows.length ? rows[rows.length - 1].index + 1 : 0;
  if (cursor.offset > maxLinePlus1) {
    console.warn(
      `[tg] cursor stranded: offset=${cursor.offset} > lastLine+1=${maxLinePlus1}; resetting to 0`
    );
    softFail(
      'tg-daemon/cursorStranded',
      new Error('outbox cursor offset past EOF'),
      { offset: cursor.offset, maxLinePlus1 }
    );
    cursor = { offset: 0, last_id: cursor.last_id };
    saveCursor(cursor);
  }

  const sentIds = loadSentIdSet();
  let nextOffset = cursor.offset;
  let nextLastId = cursor.last_id;

  for (const { index, obj } of rows) {
    const hasId = obj != null && obj.id != null;

    // Prefer id over index: stamped rows (tg-agent makeOutboxId) are gated by SENT/last_id.
    // Index skip is only for id-less legacy rows — position is their sole progress marker.
    if (!hasId && index < cursor.offset) {
      console.debug(
        `[tg] skip id-less row index=${index} below cursor.offset=${cursor.offset}`
      );
      continue;
    }
    if (hasId && index < cursor.offset) {
      // Still scan: after a silent strand without length mismatch, id-dedupe decides.
      console.debug(
        `[tg] recheck id=${obj.id} at index=${index} < cursor.offset=${cursor.offset}`
      );
    }

    if (rowAlreadySent(obj, cursor, sentIds)) {
      console.debug(
        `[tg] skip already-sent id=${obj && obj.id != null ? obj.id : '(none)'} index=${index}`
      );
      nextOffset = Math.max(nextOffset, index + 1);
      if (hasId) nextLastId = obj.id;
      continue;
    }

    if (obj.sent === true || obj.status === 'sent') {
      console.debug(`[tg] skip status-sent index=${index}`);
      nextOffset = Math.max(nextOffset, index + 1);
      continue;
    }

    const text =
      obj.text != null
        ? String(obj.text)
        : obj.message != null
          ? String(obj.message)
          : obj.body != null
            ? String(obj.body)
            : '';

    if (!text && !obj.media_path) {
      softFail('tg-daemon/outboxEmpty', new Error('empty outbound row'), {
        index,
      });
      nextOffset = Math.max(nextOffset, index + 1);
      continue;
    }

    try {
      if (obj.media_path && fs.existsSync(obj.media_path)) {
        const caption = text || obj.caption || '';
        const ext = path.extname(obj.media_path).toLowerCase();
        const input = new InputFile(obj.media_path);
        if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) {
          await bot.api.sendPhoto(chatId, input, {
            caption: caption.slice(0, TG_TEXT_CAP) || undefined,
          });
        } else if (['.ogg', '.mp3', '.m4a'].includes(ext) && (obj.type === 'voice' || ext === '.ogg')) {
          await bot.api.sendVoice(chatId, input, {
            caption: caption.slice(0, TG_TEXT_CAP) || undefined,
          });
        } else {
          await bot.api.sendDocument(chatId, input, {
            caption: caption.slice(0, TG_TEXT_CAP) || undefined,
          });
        }
        logMsg('out', obj.type || 'media', fs.statSync(obj.media_path).size);
      } else {
        const chunks = splitTelegramText(text);
        for (const chunk of chunks) {
          await bot.api.sendMessage(chatId, chunk);
          logMsg('out', 'text', Buffer.byteLength(chunk, 'utf8'));
        }
      }

      const sentRow = {
        ...obj,
        sent: true,
        sent_at: new Date().toISOString(),
        channel: 'telegram',
      };
      appendJsonl(SENT, sentRow);
      if (hasId) sentIds.add(String(obj.id));

      nextOffset = Math.max(nextOffset, index + 1);
      nextLastId = hasId ? obj.id : nextLastId;
      saveCursor({
        offset: nextOffset,
        last_id: nextLastId,
      });
    } catch (err) {
      const key = hasId ? 'id:' + obj.id : 'ln:' + index + ':' + (obj.ts || '');
      const n = (_sendAttempts.get(key) || 0) + 1;
      _sendAttempts.set(key, n);
      softFail('tg-daemon/sendOutbound', err, { index, attempt: n });
      console.error(`[tg] outbound send failed (attempt ${n}/${POISON_MAX}):`, err.message);
      writeHeartbeat(true);
      if (n >= POISON_MAX) {
        // Poison row: one un-sendable row (e.g. Telegram 400 on malformed content) must never block
        // every later reply forever. Record it, advance past it, drain the queue.
        softFail('tg-daemon/poisonRow', new Error('dropping row after max send attempts'), { index, key });
        appendJsonl(SENT, { ...obj, sent: false, poisoned: true, poisoned_at: new Date().toISOString(), channel: 'telegram' });
        if (hasId) sentIds.add(String(obj.id));
        nextOffset = Math.max(nextOffset, index + 1);
        nextLastId = hasId ? obj.id : nextLastId;
        saveCursor({ offset: nextOffset, last_id: nextLastId });
        _sendAttempts.delete(key);
        continue;
      }
      return;
    }
  }

  if (nextOffset !== cursor.offset || nextLastId !== cursor.last_id) {
    saveCursor({ offset: nextOffset, last_id: nextLastId });
  }
  } finally {
    _outboundSending = false;
  }
}

async function main() {
  ensureDirs();
  const { token, chatId } = resolveConfig();

  if (!token || !/^\d{6,12}:[A-Za-z0-9_-]{30,}$/.test(token)) {
    console.error(
      'Missing/invalid TELEGRAM_BOT_TOKEN. Run: node tg-setup.cjs'
    );
    console.error(`Token seen: ${redactToken(token)}`);
    process.exit(1);
  }
  if (chatId == null || Number.isNaN(Number(chatId))) {
    console.error(
      'Missing TELEGRAM_CHAT_ID. Run: node tg-setup.cjs'
    );
    process.exit(1);
  }

  const bot = new Bot(token);
  let connected = false;

  bot.catch((err) => {
    softFail('tg-daemon/bot.catch', err.error || err);
    console.error('[tg] bot error:', (err.error || err).message || err);
  });

  bot.on('message', async (ctx) => {
    try {
      await handleInbound(bot, token, ctx, chatId);
      connected = true;
      writeHeartbeat(true);
    } catch (err) {
      softFail('tg-daemon/inbound', err);
      console.error('[tg] inbound handler error:', err.message);
    }
  });

  try {
    const me = await bot.api.getMe();
    connected = true;
    writeHeartbeat(true);
    console.log(
      `[tg] daemon up pid=${process.pid} bot=@${me.username} chat=${chatId}`
    );
  } catch (err) {
    softFail('tg-daemon/getMe', err, { token: redactToken(token) });
    console.error('[tg] getMe failed:', err.message);
    writeHeartbeat(false);
    process.exit(1);
  }

  const hbTimer = setInterval(() => writeHeartbeat(connected), HEARTBEAT_MS);
  const outTimer = setInterval(() => {
    sendOutbound(bot, chatId).catch((err) => {
      softFail('tg-daemon/outboxTick', err);
      console.error('[tg] outbox tick error:', err.message);
    });
  }, OUTBOX_POLL_MS);

  const shutdown = async (sig) => {
    console.log(`[tg] shutting down (${sig})`);
    clearInterval(hbTimer);
    clearInterval(outTimer);
    try {
      await bot.stop();
    } catch (err) {
      softFail('tg-daemon/stop', err);
    }
    writeHeartbeat(false);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  sendOutbound(bot, chatId).catch((err) => {
    softFail('tg-daemon/outboxInit', err);
  });

  bot.start({
    onStart: () => {
      connected = true;
      writeHeartbeat(true);
      console.log('[tg] long-polling started');
    },
  }).catch((err) => {
    softFail('tg-daemon/bot.start', err);
    console.error('[tg] bot.start failed:', err.message);
    writeHeartbeat(false);
    process.exit(1);
  });
}

main().catch((err) => {
  softFail('tg-daemon/main', err);
  console.error('FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
