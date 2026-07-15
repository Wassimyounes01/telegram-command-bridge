#!/usr/bin/env node
'use strict';

/**
 * tg-selftest.cjs — provable Telegram channel checks (anti-"green dashboard").
 *
 * A bot cannot receive its own messages via getUpdates. Inbound therefore cannot
 * be proven on demand; this tool never fabricates inbox rows to fake a round-trip.
 *
 * Exit 0 ONLY when every PROVABLE check (1–4) passes.
 * Checks 5–6 are honest reports and never decide pass/fail.
 */

const fs = require('fs');
const path = require('path');
const { Bot } = require('grammy');

const paths = null;

const ROOT = __dirname;
const MEMORY = path.join(ROOT, 'memory');

const ENV_PATH = path.join(ROOT, '.env');
const INBOX = path.join(MEMORY, 'inbox.jsonl');
const CHANNEL = path.join(MEMORY, 'telegram-channel.json');
const HEARTBEAT = path.join(MEMORY, 'tg-daemon-heartbeat.json');
const AGENT_LOG = path.join(MEMORY, 'tg-agent-log.jsonl');
const SOFT_FAIL = path.join(MEMORY, 'soft-failures.jsonl');

const TOKEN_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/;
const HEARTBEAT_MAX_AGE_S = 120;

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
    console.error('[tg-selftest] soft-fail write failed:', e.message);
  }
}

function redactToken(token) {
  if (!token || typeof token !== 'string') return '(none)';
  const i = token.indexOf(':');
  if (i < 0) return '***';
  return `${token.slice(0, Math.min(i, 9))}:AA…`;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    softFail('tg-selftest/readJson', err, { file: filePath });
    return null;
  }
}

/** Read a JSONL file as an array of row objects (whole-file, row-based — never byte-slice). */
function readJsonlRows(filePath) {
  if (!fs.existsSync(filePath)) return [];
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    softFail('tg-selftest/readJsonl', err, { file: filePath });
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (err) {
      softFail('tg-selftest/jsonlParse', err, { file: filePath });
    }
  }
  return rows;
}

function parseTsMs(ts) {
  if (ts == null) return NaN;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts < 1e12 ? ts * 1000 : ts;
  }
  if (typeof ts === 'string') {
    const ms = Date.parse(ts);
    return Number.isFinite(ms) ? ms : NaN;
  }
  return NaN;
}

function ageSeconds(ts) {
  const ms = parseTsMs(ts);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((Date.now() - ms) / 1000));
}

function formatAge(ageS) {
  if (ageS == null) return '(unknown age — unparseable ts)';
  return `${ageS}s ago`;
}

async function main() {
  fs.mkdirSync(MEMORY, { recursive: true });

  const results = {
    tokenConnectivity: null,
    outbound: null,
    daemonLiveness: null,
    noStackedPollers: null,
  };

  const envMap = loadEnvFile(ENV_PATH);
  const channel = readJsonSafe(CHANNEL);
  const token =
    process.env.TELEGRAM_BOT_TOKEN || envMap.TELEGRAM_BOT_TOKEN || '';
  let chatId =
    process.env.TELEGRAM_CHAT_ID || envMap.TELEGRAM_CHAT_ID || '';
  if (!chatId && channel && channel.chat_id != null) {
    chatId = String(channel.chat_id);
  }

  console.log('=== tg-selftest — provable checks only ===');
  console.log(`Token: ${redactToken(token)}`);
  console.log(`Chat:  ${chatId || '(missing)'}`);
  console.log('');

  // ── 1. TOKEN + CONNECTIVITY ──────────────────────────────────────────
  console.log('--- 1. TOKEN + CONNECTIVITY ---');
  if (!TOKEN_RE.test(token)) {
    console.error('FAIL: no valid TELEGRAM_BOT_TOKEN. Run tg-setup first.');
    console.error(`Evidence: token=${redactToken(token)} (does not match expected shape)`);
    softFail('tg-selftest/token', new Error('invalid or missing TELEGRAM_BOT_TOKEN'), {
      token: redactToken(token),
    });
    process.exit(1);
  }
  if (!chatId) {
    console.error('FAIL: no TELEGRAM_CHAT_ID. Run tg-setup first.');
    console.error('Evidence: TELEGRAM_CHAT_ID unset and telegram-channel.json has no chat_id');
    softFail('tg-selftest/chatId', new Error('missing TELEGRAM_CHAT_ID'));
    process.exit(1);
  }

  const bot = new Bot(token);
  let me;
  try {
    me = await bot.api.getMe();
  } catch (err) {
    softFail('tg-selftest/getMe', err, { token: redactToken(token) });
    console.error('FAIL: getMe rejected token');
    console.error(`Evidence: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
  if (!me || me.id == null) {
    softFail('tg-selftest/getMe', new Error('getMe returned no id'));
    console.error('FAIL: getMe returned no bot id');
    process.exit(1);
  }
  console.log(`PASS: getMe ok`);
  console.log(`Evidence: bot=@${me.username || '(no username)'} id=${me.id}`);
  results.tokenConnectivity = {
    ok: true,
    evidence: `@${me.username || '?'} id=${me.id}`,
  };
  console.log('');

  // ── 2. OUTBOUND (provable) ───────────────────────────────────────────
  console.log('--- 2. OUTBOUND (provable) ---');
  let sent;
  try {
    sent = await bot.api.sendMessage(
      Number(chatId),
      `[tg-selftest] outbound probe ${new Date().toISOString()}\n(Bot cannot echo itself — inbound is reported separately, not faked.)`
    );
  } catch (err) {
    softFail('tg-selftest/sendMessage', err, { chatId: String(chatId) });
    console.error('FAIL: sendMessage rejected');
    console.error(`Evidence: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
  if (!sent || sent.message_id == null) {
    softFail('tg-selftest/sendMessage', new Error('sendMessage returned no message_id'));
    console.error('FAIL: sendMessage returned no message_id');
    console.error(`Evidence: response=${JSON.stringify(sent)}`);
    process.exit(1);
  }
  console.log('PASS: Telegram accepted outbound message');
  console.log(`Evidence: message_id=${sent.message_id} chat_id=${sent.chat && sent.chat.id != null ? sent.chat.id : chatId}`);
  results.outbound = {
    ok: true,
    evidence: `message_id=${sent.message_id}`,
  };
  console.log('');

  // ── 3. DAEMON LIVENESS (provable) ────────────────────────────────────
  console.log('--- 3. DAEMON LIVENESS (provable) ---');
  const hb = readJsonSafe(HEARTBEAT);
  if (!hb) {
    softFail('tg-selftest/heartbeat', new Error('missing or unreadable heartbeat'), {
      file: HEARTBEAT,
    });
    console.error('FAIL: daemon heartbeat missing or unreadable');
    console.error(`Evidence: expected file ${HEARTBEAT}`);
    process.exit(1);
  }
  const connected = hb.connected === true;
  const ageS = ageSeconds(hb.ts);
  if (!connected) {
    softFail('tg-selftest/heartbeat', new Error('daemon not connected'), {
      connected: hb.connected,
      ts: hb.ts,
    });
    console.error('FAIL: daemon heartbeat connected !== true');
    console.error(`Evidence: connected=${JSON.stringify(hb.connected)} ts=${JSON.stringify(hb.ts)} age=${formatAge(ageS)}`);
    process.exit(1);
  }
  if (ageS == null) {
    softFail('tg-selftest/heartbeat', new Error('heartbeat ts unparseable'), {
      ts: hb.ts,
    });
    console.error('FAIL: daemon heartbeat ts unparseable');
    console.error(`Evidence: ts=${JSON.stringify(hb.ts)}`);
    process.exit(1);
  }
  if (ageS > HEARTBEAT_MAX_AGE_S) {
    softFail('tg-selftest/heartbeat', new Error('daemon heartbeat stale'), {
      ageS,
      maxAgeS: HEARTBEAT_MAX_AGE_S,
      ts: hb.ts,
    });
    console.error(`FAIL: daemon heartbeat stale (>${HEARTBEAT_MAX_AGE_S}s)`);
    console.error(`Evidence: ts=${hb.ts} age=${ageS}s (max ${HEARTBEAT_MAX_AGE_S}s)`);
    process.exit(1);
  }
  console.log('PASS: daemon heartbeat fresh and connected');
  console.log(`Evidence: connected=true ts=${hb.ts} age=${ageS}s (max ${HEARTBEAT_MAX_AGE_S}s)`);
  results.daemonLiveness = {
    ok: true,
    evidence: `connected=true age=${ageS}s`,
  };
  console.log('');

  // ── 4. NO STACKED POLLERS (provable) ─────────────────────────────────
  console.log('--- 4. NO STACKED POLLERS (provable) ---');
  let wh;
  try {
    wh = await bot.api.getWebhookInfo();
  } catch (err) {
    softFail('tg-selftest/getWebhookInfo', err);
    console.error('FAIL: getWebhookInfo rejected');
    console.error(`Evidence: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
  const webhookUrl = wh && typeof wh.url === 'string' ? wh.url : '';
  const pending = wh && wh.pending_update_count != null ? wh.pending_update_count : '(unknown)';
  if (webhookUrl !== '') {
    softFail('tg-selftest/getWebhookInfo', new Error('webhook url set — starves getUpdates'), {
      url: webhookUrl,
      pending_update_count: pending,
    });
    console.error('FAIL: webhook URL is set (starves long-polling getUpdates)');
    console.error(`Evidence: url=${webhookUrl} pending_update_count=${pending}`);
    process.exit(1);
  }
  console.log('PASS: no webhook registered (getUpdates path clear)');
  console.log(`Evidence: url="" (empty) pending_update_count=${pending}`);
  results.noStackedPollers = {
    ok: true,
    evidence: `url="" pending_update_count=${pending}`,
  };
  console.log('');

  // ── 5. INBOUND (NOT provable on demand — report only) ────────────────
  console.log('--- 5. INBOUND (UNPROVABLE ON DEMAND — report only) ---');
  console.log(
    'Limit: a Telegram bot cannot receive its own messages; getUpdates only delivers user→bot traffic.'
  );
  console.log('This check NEVER writes to the inbox and NEVER fabricates evidence.');
  const inboxRows = readJsonlRows(INBOX);
  const realInbound = inboxRows.filter((r) => {
    if (!r || typeof r !== 'object') return false;
    if (r.channel !== 'telegram') return false;
    if (r.selftest === true) return false;
    if (r.from === 'tg-selftest') return false;
    return true;
  });
  const count = realInbound.length;
  let newest = null;
  let newestAge = null;
  for (const row of realInbound) {
    const ms = parseTsMs(row.ts);
    if (!Number.isFinite(ms)) continue;
    if (!newest || ms > parseTsMs(newest.ts)) {
      newest = row;
      newestAge = ageSeconds(row.ts);
    }
  }
  if (count === 0) {
    console.log('Report: real telegram inbound rows = 0');
    console.log(
      'INBOUND PATH UNPROVEN — no non-selftest telegram rows have ever been recorded.'
    );
    console.log(
      'Only way to prove inbound: the operator must message the bot; the daemon appends a real inbox row.'
    );
  } else {
    console.log(`Report: real telegram inbound rows = ${count}`);
    console.log(
      `Evidence: newest ts=${newest && newest.ts != null ? newest.ts : '(none)'} age=${formatAge(newestAge)}` +
        (newest && newest.from != null ? ` from=${newest.from}` : '')
    );
  }
  console.log('(Does not affect exit code — known limit, honestly reported.)');
  console.log('');

  // ── 6. AGENT LANE (report only) ──────────────────────────────────────
  console.log('--- 6. AGENT LANE (report only) ---');
  const agentRows = readJsonlRows(AGENT_LOG);
  if (agentRows.length === 0) {
    console.log('Report: agent has never run (tg-agent-log.jsonl empty or missing).');
  } else {
    let latest = null;
    let latestMs = -Infinity;
    for (const row of agentRows) {
      if (!row || typeof row !== 'object') continue;
      const ms = parseTsMs(row.ts);
      if (!Number.isFinite(ms)) continue;
      if (ms >= latestMs) {
        latestMs = ms;
        latest = row;
      }
    }
    if (!latest) {
      latest = agentRows[agentRows.length - 1];
    }
    const outcome = latest && latest.outcome != null ? latest.outcome : '(no outcome field)';
    const agentAge = latest ? ageSeconds(latest.ts) : null;
    console.log(`Report: newest agent outcome=${JSON.stringify(outcome)} age=${formatAge(agentAge)}`);
    if (latest && latest.ts != null) {
      console.log(`Evidence: ts=${latest.ts}`);
    }
    if (outcome === 'error') {
      const softRows = readJsonlRows(SOFT_FAIL);
      let match = null;
      for (let i = softRows.length - 1; i >= 0; i--) {
        const s = softRows[i];
        if (!s || typeof s !== 'object') continue;
        const where = typeof s.where === 'string' ? s.where : '';
        if (where.includes('tg-agent') || where.includes('agent')) {
          match = s;
          break;
        }
      }
      if (match) {
        console.log(
          `Matching soft-failure: where=${match.where} error=${match.error || '(none)'}` +
            (match.ts ? ` ts=${match.ts}` : '')
        );
      } else {
        console.log('No matching soft-failure reason found in soft-failures.jsonl.');
      }
    }
  }
  console.log('(Does not affect exit code.)');
  console.log('');

  // ── SUMMARY ──────────────────────────────────────────────────────────
  console.log('========== SUMMARY ==========');
  console.log('PASSED (provable):');
  console.log(`  1. TOKEN+CONNECTIVITY — ${results.tokenConnectivity.evidence}`);
  console.log(`  2. OUTBOUND           — ${results.outbound.evidence}`);
  console.log(`  3. DAEMON LIVENESS    — ${results.daemonLiveness.evidence}`);
  console.log(`  4. NO STACKED POLLERS — ${results.noStackedPollers.evidence}`);
  console.log('UNPROVABLE-BY-DESIGN (reported, not scored):');
  console.log(
    '  5. INBOUND — bot cannot receive its own messages; only a human (the operator) messaging the bot proves getUpdates→inbox.'
  );
  console.log(
    '  6. AGENT LANE — observational; last outcome reported above, never used to fake a channel pass.'
  );
  console.log('Exit 0: all provable checks (1–4) passed. No inbox writes. No fabricated echo.');
  process.exit(0);
}

main().catch((err) => {
  softFail('tg-selftest/main', err);
  console.error('FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
