#!/usr/bin/env node
'use strict';

/**
 * tg-watch.cjs — supervisor for tg-daemon.
 * Restarts on dead pid or stale heartbeat; health earned via getMe().
 * Also watches the shared inbox and spawns tg-agent on inbound messages.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Bot } = require('grammy');

const paths = null;

const ROOT = __dirname;
const MEMORY = path.join(ROOT, 'memory');

const ENV_PATH = path.join(ROOT, '.env');
const HEARTBEAT = path.join(MEMORY, 'tg-daemon-heartbeat.json');
const STATUS = path.join(MEMORY, 'tg-watchdog-status.json');
const PID_FILE = path.join(MEMORY, 'tg-daemon.pid');
const SOFT_FAIL = path.join(MEMORY, 'soft-failures.jsonl');
const DAEMON = path.join(__dirname, 'tg-daemon.cjs');
// Telegram daemon writes to the shared inbox on purpose — its consumers read it.
const INBOX = path.join(MEMORY, 'inbox.jsonl');
const AGENT = path.join(__dirname, 'tg-agent.cjs');

const STALE_MS = 120_000;
const TICK_MS = 15_000;
const GETME_MAX_AGE_MS = 5 * 60_000;
const INBOX_DEBOUNCE_MS = 2500;
const INBOX_POLL_MS = 20_000;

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
    console.error('[tg-watch] soft-fail write failed:', e.message);
  }
}

function atomicWrite(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, contents, 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    softFail('tg-watch/readJson', err, { file: filePath });
    return fallback;
  }
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function readDaemonPid() {
  const hb = readJsonSafe(HEARTBEAT, null);
  if (hb && typeof hb.pid === 'number') return hb.pid;
  try {
    if (fs.existsSync(PID_FILE)) {
      const n = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (!Number.isNaN(n)) return n;
    }
  } catch (err) {
    softFail('tg-watch/readPid', err);
  }
  return null;
}

function heartbeatStale() {
  const hb = readJsonSafe(HEARTBEAT, null);
  if (!hb || !hb.ts) return true;
  const age = Date.now() - new Date(hb.ts).getTime();
  return Number.isNaN(age) || age > STALE_MS;
}

let child = null;
let lastGetMeOkTs = null;
let lastSpawnAt = 0;
const SPAWN_GRACE_MS = 60_000;

let inboxDebounce = null;
let lastInboxMtimeMs = 0;

function trigger() {
  if (inboxDebounce) clearTimeout(inboxDebounce);
  // 2.5s debounce: let a burst of quick messages settle, then reply to them together.
  inboxDebounce = setTimeout(() => {
    inboxDebounce = null;
    const agentChild = spawn(process.execPath, [AGENT], {
      cwd: ROOT,
      windowsHide: true,
      stdio: 'ignore',
    });
    agentChild.on('error', (err) => {
      softFail('tg-watch/spawnAgent', err);
      console.error('[tg-watch] spawn tg-agent failed:', err.message);
    });
    console.log(
      '[tg-watch] inbound detected -> tg-agent spawned @ ' +
        new Date().toISOString()
    );
  }, INBOX_DEBOUNCE_MS);
}

function inboxMtimeMs() {
  try {
    if (!fs.existsSync(INBOX)) return 0;
    return fs.statSync(INBOX).mtimeMs;
  } catch (err) {
    softFail('tg-watch/inboxStat', err);
    return 0;
  }
}

function startInboxWatcher() {
  // Ensure the file exists — fs.watch throws if the path is missing.
  if (!fs.existsSync(INBOX)) {
    fs.writeFileSync(INBOX, '', 'utf8');
  }
  lastInboxMtimeMs = inboxMtimeMs();

  try {
    fs.watch(INBOX, () => {
      lastInboxMtimeMs = inboxMtimeMs();
      trigger();
    });
  } catch (err) {
    softFail('tg-watch/inboxWatch', err);
    console.error('[tg-watch] fs.watch inbox failed:', err.message);
  }

  // Safety-net: Windows fs.watch often misses appends from another process.
  setInterval(() => {
    const mtime = inboxMtimeMs();
    if (mtime > lastInboxMtimeMs) {
      lastInboxMtimeMs = mtime;
      trigger();
    }
  }, INBOX_POLL_MS);
}

function writeStatus(extra) {
  const getMeAge =
    lastGetMeOkTs != null ? Date.now() - new Date(lastGetMeOkTs).getTime() : null;
  const daemon_healthy =
    lastGetMeOkTs != null &&
    getMeAge != null &&
    getMeAge < GETME_MAX_AGE_MS;

  const status = {
    ts: new Date().toISOString(),
    daemon_healthy,
    last_getme_ok_ts: lastGetMeOkTs,
    getme_age_ms: getMeAge,
    pid: readDaemonPid(),
    pid_alive: isPidAlive(readDaemonPid()),
    heartbeat_stale: heartbeatStale(),
    ...(extra || {}),
  };
  try {
    atomicWrite(STATUS, JSON.stringify(status, null, 2) + '\n');
  } catch (err) {
    softFail('tg-watch/writeStatus', err);
  }
  return status;
}

function spawnDaemon() {
  if (child && !child.killed) {
    try {
      child.kill('SIGTERM');
    } catch (err) {
      softFail('tg-watch/killOld', err);
    }
  }
  // Also kill any daemon recorded in PID_FILE that is NOT the supervised child — an adopted/orphaned
  // daemon from a prior tg-watch. Two daemons long-polling the same token = getUpdates 409 Conflict.
  const recordedPid = readDaemonPid();
  if (recordedPid && (!child || recordedPid !== child.pid) && isPidAlive(recordedPid)) {
    try {
      process.kill(recordedPid, 'SIGKILL');
      console.log(`[tg-watch] killed orphaned daemon pid=${recordedPid} before respawn`);
    } catch (err) {
      softFail('tg-watch/killAdopted', err);
    }
  }

  console.log(`[tg-watch] starting daemon: ${DAEMON}`);
  lastSpawnAt = Date.now();
  // Capture this spawn's own child ref so a LATE exit of an old child can't null the NEW child (which
  // would make needsRestart spawn yet another daemon → two daemons fighting over getUpdates).
  const thisChild = spawn(process.execPath, [DAEMON], {
    cwd: ROOT,
    detached: false,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: process.env,
  });
  child = thisChild;

  try {
    atomicWrite(PID_FILE, String(thisChild.pid) + '\n');
  } catch (err) {
    softFail('tg-watch/writePid', err);
  }

  thisChild.on('exit', (code, signal) => {
    console.log(
      `[tg-watch] daemon exited code=${code} signal=${signal}`
    );
    softFail(
      'tg-watch/daemonExit',
      new Error(`exit code=${code} signal=${signal}`)
    );
    if (child === thisChild) child = null;
  });

  thisChild.on('error', (err) => {
    softFail('tg-watch/spawn', err);
    console.error('[tg-watch] spawn error:', err.message);
    if (child === thisChild) child = null;
  });

  return thisChild;
}

function needsRestart() {
  const pid = readDaemonPid();
  const alive = isPidAlive(pid);
  const supervisedAlive = !!(child && child.pid && isPidAlive(child.pid));
  if (supervisedAlive) {
    if (Date.now() - lastSpawnAt < SPAWN_GRACE_MS) {
      return { yes: false, reason: 'spawn_grace' };
    }
  }
  if (!alive && !supervisedAlive) return { yes: true, reason: 'pid_dead' };
  if (heartbeatStale()) {
    if (supervisedAlive && Date.now() - lastSpawnAt < SPAWN_GRACE_MS) {
      return { yes: false, reason: 'spawn_grace' };
    }
    return { yes: true, reason: 'heartbeat_stale' };
  }
  return { yes: false, reason: 'ok' };
}

async function probeGetMe() {
  const envMap = loadEnvFile(ENV_PATH);
  const token =
    process.env.TELEGRAM_BOT_TOKEN || envMap.TELEGRAM_BOT_TOKEN || '';
  if (!token || !/^\d{6,12}:[A-Za-z0-9_-]{30,}$/.test(token)) {
    return false;
  }
  try {
    const bot = new Bot(token);
    await bot.api.getMe();
    lastGetMeOkTs = new Date().toISOString();
    return true;
  } catch (err) {
    softFail('tg-watch/getMe', err);
    console.error('[tg-watch] getMe failed:', err.message);
    return false;
  }
}

async function tick() {
  const check = needsRestart();
  if (check.yes) {
    console.log(`[tg-watch] restart needed: ${check.reason}`);
    const pid = readDaemonPid();
    if (pid && !isPidAlive(pid)) {
      try {
        if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
      } catch (err) {
        softFail('tg-watch/reclaimPid', err);
      }
    }
    spawnDaemon();
  }

  await probeGetMe();
  const status = writeStatus({ restart_reason: check.reason });
  console.log(
    `[tg-watch] healthy=${status.daemon_healthy} pid_alive=${status.pid_alive} hb_stale=${status.heartbeat_stale} getme=${status.last_getme_ok_ts || 'never'}`
  );
}

async function main() {
  fs.mkdirSync(MEMORY, { recursive: true });

  const envMap = loadEnvFile(ENV_PATH);
  if (
    !(process.env.TELEGRAM_BOT_TOKEN || envMap.TELEGRAM_BOT_TOKEN) ||
    !(process.env.TELEGRAM_CHAT_ID || envMap.TELEGRAM_CHAT_ID)
  ) {
    console.error(
      'Telegram not linked. Run: node tg-setup.cjs'
    );
    process.exit(1);
  }

  console.log(`[tg-watch] supervisor up pid=${process.pid}`);
  const pid = readDaemonPid();
  if (!isPidAlive(pid) || heartbeatStale()) {
    spawnDaemon();
  } else {
    console.log(`[tg-watch] existing daemon pid=${pid} looks alive`);
  }

  await probeGetMe();
  writeStatus({ boot: true });

  startInboxWatcher();
  // Catch up on any messages that arrived while the watcher was down.
  trigger();

  const timer = setInterval(() => {
    tick().catch((err) => {
      softFail('tg-watch/tick', err);
      console.error('[tg-watch] tick error:', err.message);
    });
  }, TICK_MS);

  const shutdown = () => {
    clearInterval(timer);
    if (inboxDebounce) clearTimeout(inboxDebounce);
    if (child && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch (err) {
        softFail('tg-watch/shutdown', err);
      }
    }
    writeStatus({ shutting_down: true });
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  softFail('tg-watch/main', err);
  console.error('FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
