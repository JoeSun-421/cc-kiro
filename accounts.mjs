// accounts.mjs: multi-account credential pool, isolated HOME prep for KIRO_API_KEY profiles,
// error classification, and persistent cooldown/failover state for cc_adapt.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const REAL_HOME = homedir();
export const CC_ADAPT_DIR = process.env.CC_ADAPT_HOME || join(REAL_HOME, 'cc_adapt');
export const ACCOUNTS_PATH = process.env.CC_ADAPT_ACCOUNTS || join(CC_ADAPT_DIR, 'accounts.json');
export const STATE_PATH = process.env.CC_ADAPT_STATE || join(CC_ADAPT_DIR, 'state.json');
export const PROFILES_DIR = join(CC_ADAPT_DIR, 'profiles');

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

// Runtime assets under ~/Library/Application Support/kiro-cli shared read-only with isolated API-key profiles
// (explicitly excluding data.sqlite3 and .refresh.lock so stored login never overrides KIRO_API_KEY).
const SHARED_SUPPORT_ITEMS = [
  'node',
  'node.sha256',
  'bun',
  'bun.sha256',
  'kas',
  'tui.js',
  'tui.js.sha256',
  'tui.js.jsc',
  'tui.js.jsc.sha256',
  'feed-cache.etag',
  'feed-cache.json',
  'feed-cache.source',
  'feed.json',
];

export function resolveKiroBin() {
  if (process.env.KIRO_BIN) return process.env.KIRO_BIN;
  const localBin = join(REAL_HOME, '.local', 'bin', 'kiro-cli');
  if (existsSync(localBin)) return localBin;
  return 'kiro-cli';
}

export function maskSecret(key) {
  const s = String(key || '');
  if (s.length <= 8) return s ? '***' : '';
  return s.slice(0, 4) + '...' + s.slice(-4);
}

export function loadAccountConfigs(log = () => {}) {
  let accounts = [];
  if (existsSync(ACCOUNTS_PATH)) {
    try {
      const raw = JSON.parse(readFileSync(ACCOUNTS_PATH, 'utf8'));
      const list = Array.isArray(raw) ? raw : Array.isArray(raw.accounts) ? raw.accounts : [];
      accounts = list.filter((a) => a && a.enabled !== false && a.id);
    } catch (e) {
      log('failed to parse ' + ACCOUNTS_PATH + ': ' + e.message);
    }
  }
  // Optional env override/append: CC_ADAPT_API_KEYS=ksk_a,ksk_b
  const envKeys = String(process.env.CC_ADAPT_API_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (envKeys.length) {
    const existingKeys = new Set(accounts.map((a) => a.apiKey).filter(Boolean));
    envKeys.forEach((k, idx) => {
      if (!existingKeys.has(k)) {
        accounts.push({
          id: 'env-key-' + (idx + 1),
          label: 'KIRO_API_KEY (' + maskSecret(k) + ')',
          type: 'api_key',
          apiKey: k,
        });
      }
    });
  }
  if (!accounts.length) {
    accounts.push({ id: 'default', label: 'kiro-cli login', type: 'login' });
  }
  return accounts.map((a, idx) => ({
    id: String(a.id || 'acct-' + (idx + 1)),
    label: String(a.label || a.id || 'acct-' + (idx + 1)),
    type: a.type === 'api_key' || a.apiKey ? 'api_key' : 'login',
    apiKey: a.apiKey ? String(a.apiKey).trim() : '',
    homeDir: a.homeDir ? String(a.homeDir) : '',
  }));
}

export function prepareProfileHome(account, log = () => {}) {
  if (account.type !== 'api_key') return REAL_HOME;
  const safeId = account.id.replace(/[^a-zA-Z0-9._-]/g, '_');
  const profHome = account.homeDir || join(PROFILES_DIR, safeId);
  const srcSupport = join(REAL_HOME, 'Library', 'Application Support', 'kiro-cli');
  const dstSupport = join(profHome, 'Library', 'Application Support', 'kiro-cli');
  const dstKiroSettings = join(profHome, '.kiro', 'settings');
  mkdirSync(dstSupport, { recursive: true, mode: 0o700 });
  mkdirSync(dstKiroSettings, { recursive: true, mode: 0o700 });
  try { chmodSync(profHome, 0o700); } catch {}

  for (const item of SHARED_SUPPORT_ITEMS) {
    const src = join(srcSupport, item);
    const dst = join(dstSupport, item);
    if (!existsSync(src)) continue;
    try {
      const st = lstatSync(dst);
      if (st.isSymbolicLink()) continue;
    } catch {
      try { symlinkSync(src, dst); } catch (e) { log('symlink failed for ' + item + ': ' + e.message); }
    }
  }
  // Ensure no accidental stored login database exists in the API-key profile
  for (const forbidden of ['data.sqlite3', '.refresh.lock']) {
    const p = join(dstSupport, forbidden);
    try {
      if (existsSync(p) && lstatSync(p).isSymbolicLink()) unlinkSync(p);
    } catch {}
  }
  // Copy non-secret CLI engine preferences (v3 engine, effort defaults, no animations) once if missing
  const srcCliJson = join(REAL_HOME, '.kiro', 'settings', 'cli.json');
  const dstCliJson = join(dstKiroSettings, 'cli.json');
  if (existsSync(srcCliJson) && !existsSync(dstCliJson)) {
    try { copyFileSync(srcCliJson, dstCliJson); } catch {}
  }
  return profHome;
}

export function buildAccountEnv(account, log = () => {}) {
  const env = { ...process.env };
  const localBinDir = join(REAL_HOME, '.local', 'bin');
  if (env.PATH && !env.PATH.split(':').includes(localBinDir)) {
    env.PATH = localBinDir + ':' + env.PATH;
  }
  if (account.type === 'api_key') {
    env.HOME = prepareProfileHome(account, log);
    env.KIRO_API_KEY = account.apiKey;
  } else {
    env.HOME = REAL_HOME;
    delete env.KIRO_API_KEY;
  }
  return env;
}

// Classify whether a kiro-cli / KRS error means this account is exhausted, rate-limited,
// blocked, or missing a model — and whether we should fail over to another account.
export function classifyAccountError(errMessage, stderrText = '') {
  const combined = String(errMessage || '') + '\n' + String(stderrText || '');
  const s = combined.toLowerCase();

  // Monthly / weekly / overage / credit exhaustion
  if (
    /monthly_request_count|reached your monthly usage limit|overagelimitreachederror|overage_request_limit_exceeded|reached your overage limit|out of credits|no credits|credits?\s+exhausted|insufficient\s+credits|credit\s+limit|usage\s+limit\s+reached|servicequotaexceeded|quota_exceeded|quota\s+exceeded|http\s+402|\b402\b.*payment/i.test(combined)
  ) {
    return { failover: true, category: 'quota_exhausted', cooldownMs: 12 * HOUR, stopProc: true };
  }
  if (/weekly_request_count|reached your weekly usage limit/i.test(combined)) {
    return { failover: true, category: 'quota_weekly', cooldownMs: 12 * HOUR, stopProc: true };
  }
  if (/daily_request_count|reached your daily usage limit/i.test(combined)) {
    return { failover: true, category: 'quota_daily', cooldownMs: 6 * HOUR, stopProc: true };
  }
  if (/hourly_request_count|reached your hourly usage limit|credit_consumption_rate_exceeded/i.test(combined)) {
    return { failover: true, category: 'quota_hourly', cooldownMs: 65 * MIN, stopProc: true };
  }
  if (/reached your usage limit|limitexceededexception|\blimit_exceeded\b/i.test(combined)) {
    return { failover: true, category: 'quota_limit', cooldownMs: 6 * HOUR, stopProc: true };
  }

  // Account suspended / blocked / invalid credentials
  if (
    /accountsuspendedexception|newuseraccesspausederror|kiro access not available for this account|not logged in|invalid.*api.?key|unauthorizedexception|accessdeniedexception|forbiddenexception|expiredtokenexception|http\s+401|http\s+403/i.test(combined)
  ) {
    return { failover: true, category: 'auth_or_blocked', cooldownMs: 6 * HOUR, stopProc: true };
  }

  // Auth refresh failure (often transient or expired session on login account)
  if (/auth refresh callback failed|auth refresh failed|failed to refresh.*token|invalid_grant/i.test(combined)) {
    return { failover: true, category: 'auth_refresh_failed', cooldownMs: 30 * MIN, stopProc: true };
  }

  // Rate limit / throttling
  if (/requestthrottledexception|throttlingexception|toomanyrequests|too many requests|http\s+429|rate.?limit/i.test(combined)) {
    return { failover: true, category: 'rate_limited', cooldownMs: 5 * MIN, stopProc: false };
  }

  // Model unavailable on this account: fail over for this request only (no global cooldown)
  if (/invalid_model_id|is not available\.\s*please select a different model|insufficient_model_capacity/i.test(combined)) {
    return { failover: true, category: 'model_unavailable', cooldownMs: 0, stopProc: false };
  }

  // Generic sanity check for subtle credit wording
  if (s.includes('usage limit') || s.includes('credit') && (s.includes('limit') || s.includes('exceed') || s.includes('exhaust'))) {
    return { failover: true, category: 'quota_generic', cooldownMs: 6 * HOUR, stopProc: true };
  }

  return { failover: false, category: 'other', cooldownMs: 0, stopProc: false };
}

export class AccountPool {
  constructor(accounts, log = () => {}) {
    this.log = log;
    this.accounts = accounts;
    this.activeId = accounts[0] ? accounts[0].id : null;
    this.state = new Map();
    for (const a of accounts) {
      this.state.set(a.id, {
        cooldownUntil: 0,
        lastReason: null,
        lastError: null,
        lastUsedAt: 0,
        requests: 0,
        failures: 0,
      });
    }
    this.loadState();
  }

  loadState() {
    if (!existsSync(STATE_PATH)) return;
    try {
      const raw = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      const now = Date.now();
      if (raw.activeId && this.state.has(raw.activeId)) {
        this.activeId = raw.activeId;
      }
      if (raw.accounts && typeof raw.accounts === 'object') {
        for (const [id, st] of Object.entries(raw.accounts)) {
          if (!this.state.has(id) || !st) continue;
          const cur = this.state.get(id);
          if (typeof st.cooldownUntil === 'number' && st.cooldownUntil > now) {
            cur.cooldownUntil = st.cooldownUntil;
            cur.lastReason = st.lastReason || null;
            cur.lastError = st.lastError || null;
          }
        }
      }
    } catch (e) {
      this.log('could not load ' + STATE_PATH + ': ' + e.message);
    }
  }

  saveState() {
    const out = {
      updatedAt: new Date().toISOString(),
      activeId: this.activeId,
      accounts: {},
    };
    for (const [id, st] of this.state.entries()) {
      out.accounts[id] = {
        cooldownUntil: st.cooldownUntil,
        lastReason: st.lastReason,
        lastError: st.lastError,
      };
    }
    try {
      writeFileSync(STATE_PATH, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
    } catch {}
  }

  getById(id) {
    return this.accounts.find((a) => a.id === id) || null;
  }

  // Ordered candidate accounts for the next request:
  // 1) Active account first (if healthy), then other healthy accounts in configured order.
  // 2) If all accounts are in cooldown, try them ordered by earliest cooldownUntil so recovery is automatic.
  candidates() {
    const now = Date.now();
    const active = this.accounts.find((a) => a.id === this.activeId);
    const ordered = active
      ? [active, ...this.accounts.filter((a) => a.id !== active.id)]
      : [...this.accounts];

    const healthy = ordered.filter((a) => (this.state.get(a.id)?.cooldownUntil || 0) <= now);
    if (healthy.length) return healthy;

    // All accounts in cooldown: probe in order of earliest expiry
    return [...ordered].sort(
      (a, b) => (this.state.get(a.id)?.cooldownUntil || 0) - (this.state.get(b.id)?.cooldownUntil || 0),
    );
  }

  markSuccess(id) {
    const st = this.state.get(id);
    if (!st) return;
    st.requests += 1;
    st.lastUsedAt = Date.now();
    const changed = this.activeId !== id || st.cooldownUntil > 0;
    st.cooldownUntil = 0;
    st.lastReason = null;
    st.lastError = null;
    this.activeId = id;
    if (changed) this.saveState();
  }

  markCooldown(id, category, cooldownMs, errMsg) {
    const st = this.state.get(id);
    if (!st) return;
    st.failures += 1;
    st.lastReason = category;
    st.lastError = String(errMsg || '').slice(0, 240);
    if (cooldownMs > 0) {
      st.cooldownUntil = Date.now() + cooldownMs;
      // Advance activeId to the next healthy account if available
      const next = this.candidates().find((a) => a.id !== id);
      if (next) this.activeId = next.id;
      this.saveState();
    }
  }

  switchTo(id) {
    const acct = this.getById(id);
    if (!acct) return false;
    const st = this.state.get(id);
    st.cooldownUntil = 0;
    st.lastReason = null;
    st.lastError = null;
    this.activeId = id;
    this.saveState();
    return true;
  }

  resetAll() {
    for (const st of this.state.values()) {
      st.cooldownUntil = 0;
      st.lastReason = null;
      st.lastError = null;
    }
    this.activeId = this.accounts[0] ? this.accounts[0].id : null;
    this.saveState();
  }

  summary() {
    const now = Date.now();
    return this.accounts.map((a) => {
      const st = this.state.get(a.id);
      const inCooldown = st.cooldownUntil > now;
      return {
        id: a.id,
        label: a.label,
        type: a.type,
        keyHint: a.type === 'api_key' ? maskSecret(a.apiKey) : null,
        active: a.id === this.activeId,
        status: inCooldown ? 'cooldown' : 'ready',
        cooldownUntil: inCooldown ? new Date(st.cooldownUntil).toISOString() : null,
        lastReason: st.lastReason,
        lastError: st.lastError,
        requests: st.requests,
        failures: st.failures,
      };
    });
  }
}
