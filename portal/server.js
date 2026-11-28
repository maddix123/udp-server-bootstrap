import express from 'express';
import cors from 'cors';
import { exec, execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', true);   // correct protocol/host behind a reverse proxy
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


// ===== Maddix Android app API helpers =====
const APP_ADS_FILE = path.join(__dirname, 'app_ads.json');
if (typeof readJson === 'undefined') {
  globalThis.readJson = function(file, fallback) { try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(e); } return fallback; };
  globalThis.writeJson = function(file, data) { fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n'); };
}
function activeAds() {
  const now = Date.now();
  return readJson(APP_ADS_FILE, []).filter(a => a.enabled !== false && (!a.expiresAt || Date.parse(a.expiresAt) >= now));
}


// ==================== CONFIGURATION ====================
// Nothing secret lives in this repository. Everything comes from config.json next to
// this file (written by install.sh, mode 0600) or from environment variables.
const CONFIG_FILE = process.env.UDP_PORTAL_CONFIG || path.join(__dirname, 'config.json');
const FILE_CONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) { return {}; }
})();
function cfg(pathStr, envName, fallback) {
  const parts = pathStr.split('.');
  let v = FILE_CONFIG;
  for (const p of parts) { v = v && typeof v === 'object' ? v[p] : undefined; }
  if (v === undefined || v === null || v === '') v = envName ? process.env[envName] : undefined;
  return (v === undefined || v === null || v === '') ? fallback : v;
}
const ADMIN_USER = String(cfg('admin_user', 'PORTAL_ADMIN_USER', 'admin'));
const ADMIN_PASSWORD = String(cfg('admin_password', 'PORTAL_ADMIN_PASSWORD', ''));
if (!ADMIN_PASSWORD) {
  console.error(`[portal] no admin password configured. Put {"admin_password": "..."} in ${CONFIG_FILE} or set PORTAL_ADMIN_PASSWORD.`);
  process.exit(1);
}
const BRAND_NAME = String(cfg('brand.name', 'PORTAL_BRAND_NAME', 'UDP Portal'));
const SUPPORT_EMAIL = String(cfg('brand.support_email', 'PORTAL_SUPPORT_EMAIL', ''));
const MAIL_FROM = `"${BRAND_NAME}" <${SUPPORT_EMAIL || 'no-reply@localhost'}>`;
const MAIL_DOMAIN = (SUPPORT_EMAIL.split('@')[1] || 'localhost');
const ADMIN_EMAILS = (() => {
  const v = cfg('admin_emails', 'PORTAL_ADMIN_EMAILS', '');
  if (Array.isArray(v)) return v.filter(Boolean);
  return String(v).split(',').map(x => x.trim()).filter(Boolean);
})();
const APP_STATE_FILE = path.join(__dirname, 'app_state.json');
const APP_CLIENTS_FILE = path.join(__dirname, 'app_clients.json');
const APP_NOTIFICATIONS_FILE = path.join(__dirname, 'app_notifications.json');
const APP_AUTH_SECRET = String(cfg('session_secret', 'PORTAL_SESSION_SECRET', '') || crypto.randomBytes(32).toString('hex'));

function readJson(file, fallback) {
  try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(e); }
  return fallback;
}
function writeJson(file, data) { fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n'); }
function defaultAppState() { return { versionCode: 13, versionName: '1.5.0', apkUrl: '', releaseNotes: `${BRAND_NAME} UDP Custom build.`, updatedAt: new Date().toISOString() }; }
function signSession(value) { return crypto.createHmac('sha256', APP_AUTH_SECRET).update(value).digest('hex'); }
function parseCookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').map(v => v.trim()).filter(Boolean).map(v => { const i=v.indexOf('='); return [decodeURIComponent(v.slice(0,i)), decodeURIComponent(v.slice(i+1))]; })); }
function isAdmin(req) { const c=parseCookies(req).maddix_admin || ''; const [u,t,sig]=c.split('|'); return u===ADMIN_USER && t && sig===signSession(`${u}|${t}`); }
function loginPage(error='') { return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${BRAND_NAME} — Admin Login</title><style>body{margin:0;background:#0b0f19;color:#f3f4f6;font-family:Segoe UI,Arial;display:grid;place-items:center;min-height:100vh}.card{background:#151d30;border:1px solid #24314f;border-radius:18px;padding:26px;width:min(420px,92vw)}input,button{width:100%;box-sizing:border-box;padding:13px;border-radius:10px;border:1px solid #334155;background:#0b0f19;color:#fff;margin:8px 0}button{background:#4f46e5;border:0;font-weight:700}.bad{color:#fca5a5}</style></head><body><form class="card" method="post" action="/login"><h1>${BRAND_NAME}</h1><p>Login required</p>${error?`<p class="bad">${error}</p>`:''}<input name="username" value="admin" placeholder="Username" required><input type="password" name="password" placeholder="Password" required><button>Login</button></form></body></html>`; }

// Mobile app API is intentionally public: app version, portal messages, and client self-contact updates.
app.get('/api/brand', (req, res) => res.json({
  ok: true,
  name: BRAND_NAME,
  support_email: SUPPORT_EMAIL,
  mail_enabled: MAIL_ENABLED
}));

app.get('/api/app/version', (req, res) => res.json({ ok: true, app: readJson(APP_STATE_FILE, defaultAppState()) }));
app.get('/api/app/notifications', (req, res) => {
  const now = Date.now();
  const list = readJson(APP_NOTIFICATIONS_FILE, []);
  const active = list.filter(n => n.enabled !== false && (!n.expiresAt || Date.parse(n.expiresAt) >= now));
  res.json({ ok: true, clientId: String(req.query.clientId || ''), notifications: active });
});
app.post('/api/app/contact', (req, res) => {
  const body = req.body || {};
  const clientId = String(body.clientId || crypto.randomBytes(8).toString('hex')).replace(/[^A-Za-z0-9._-]/g, '');
  const clients = readJson(APP_CLIENTS_FILE, {});
  clients[clientId] = {
    clientId,
    name: String(body.name || '').slice(0,80),
    phone: String(body.phone || '').slice(0,40),
    email: String(body.email || '').slice(0,120),
    telegram: String(body.telegram || '').slice(0,80),
    device: String(body.device || '').slice(0,160),
    appVersion: String(body.appVersion || '').slice(0,40),
    updatedAt: new Date().toISOString(),
    ip: req.ip
  };
  writeJson(APP_CLIENTS_FILE, clients);
  res.json({ ok: true, clientId, message: 'Contact information updated' });
});

app.get('/login', (req, res) => res.send(loginPage()));
app.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  if (username === ADMIN_USER && password === ADMIN_PASSWORD) {
    const t = Date.now().toString();
    const sig = signSession(`${username}|${t}`);
    res.setHeader('Set-Cookie', `maddix_admin=${encodeURIComponent(`${username}|${t}|${sig}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    return res.redirect('/');
  }
  res.status(401).send(loginPage('Invalid username or password'));
});
app.get('/logout', (req, res) => { res.setHeader('Set-Cookie','maddix_admin=; Path=/; Max-Age=0'); res.redirect('/login'); });

// Admin UI guard only. Existing API endpoints remain unchanged for current clients/tools.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  if (req.path.startsWith('/api/') || req.path === '/login' || req.path === '/logout') return next();
  if (isAdmin(req)) return next();
  return res.status(401).send(loginPage());
});

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'frontend')));

// Helper to run bash commands
const execPromise = (cmd) => {
  return new Promise((resolve, reject) => {
    exec(cmd, (error, stdout, stderr) => {
      if (error) {
        reject(error);
      } else {
        resolve(stdout.trim());
      }
    });
  });
};

// ==================== SMTP NODEMAILER SETTINGS ====================
function open_pass() { try { return fs.readFileSync(path.join(__dirname, '.smtp_pass'), 'utf8').trim(); } catch (e) { return ''; } }

const transporter = nodemailer.createTransport({
  host: String(cfg('smtp.host', 'SMTP_HOST', 'localhost')),
  port: Number(cfg('smtp.port', 'SMTP_PORT', 587)),
  secure: String(cfg('smtp.secure', 'SMTP_SECURE', 'false')) === 'true' || Number(cfg('smtp.port', 'SMTP_PORT', 587)) === 465,
  auth: {
    user: String(cfg('smtp.user', 'SMTP_USER', '')),
    pass: String(cfg('smtp.pass', 'SMTP_PASS', '') || open_pass())
  },
  tls: { rejectUnauthorized: false }
});
// mail is optional: without SMTP credentials the portal simply runs without email
const MAIL_ENABLED = !!(cfg('smtp.host', 'SMTP_HOST', '') && cfg('smtp.user', 'SMTP_USER', ''));

// Strip HTML to a plain-text part (fixes MIME_HTML_ONLY spam flag)
function toPlain(h) {
  return String(h || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Centralized mail sender: keeps From, Reply-To, Return-Path, plain-text part,
// and unsubscribe/contact headers consistent for better deliverability.
async function sendMaddixMail(options) {
  const opts = { ...(options || {}) };
  opts.from = MAIL_FROM;
  opts.replyTo = SUPPORT_EMAIL || opts.from;
  if (!opts.text && opts.html) opts.text = toPlain(opts.html);
  opts.subject = String(opts.subject || `${BRAND_NAME} account update`).replace(/[\r\n]+/g, ' ').slice(0, 140);
  opts.messageId = opts.messageId || `<${Date.now()}.${crypto.randomBytes(8).toString('hex')}@${MAIL_DOMAIN}>`;
  opts.envelope = opts.envelope || { from: SUPPORT_EMAIL || undefined, to: opts.to };
  opts.headers = {
    'X-Auto-Response-Suppress': 'All',
    'Organization': BRAND_NAME,
    'List-Unsubscribe': `<mailto:${SUPPORT_EMAIL || 'unsubscribe@localhost'}?subject=unsubscribe>`,
    ...(opts.headers || {})
  };
  return transporter.sendMail(opts);
}

const MAIL_DELIVERY_STATE_FILE = path.join(__dirname, 'mail_delivery_state.json');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

function clientMailStateKey(kind, email, uniqueKey = '') {
  const safeEmail = String(email || '').trim().toLowerCase();
  return `${kind}:${safeEmail}:${uniqueKey}`;
}

function pruneMailState(state) {
  // Keep daily records for 45 days. Keep one-time expiration records so an
  // account that remains expired is not emailed again every day.
  const cutoff = Date.now() - 45 * 24 * 3600 * 1000;
  for (const [key, value] of Object.entries(state)) {
    if (key.startsWith('account-expired:')) continue;
    const time = Date.parse(`${value}T00:00:00Z`);
    if (!Number.isNaN(time) && time < cutoff) delete state[key];
  }
}

function shouldSendClientMail(kind, email, uniqueKey = '', oncePerDay = true) {
  if (!email) return false;
  if (!oncePerDay) return true;
  const state = readJson(MAIL_DELIVERY_STATE_FILE, {});
  return state[clientMailStateKey(kind, email, uniqueKey)] !== todayStamp();
}

function shouldSendClientMailOnce(kind, email, uniqueKey = '') {
  if (!email) return false;
  const state = readJson(MAIL_DELIVERY_STATE_FILE, {});
  return !state[clientMailStateKey(kind, email, uniqueKey)];
}

function markClientMailSent(kind, email, uniqueKey = '') {
  const state = readJson(MAIL_DELIVERY_STATE_FILE, {});
  pruneMailState(state);
  state[clientMailStateKey(kind, email, uniqueKey)] = todayStamp();
  writeJson(MAIL_DELIVERY_STATE_FILE, state);
}

function profileLineFor(serverIp, username, password) {
  return `${serverIp}:1-65535@${username}:${password}`;
}

function maddixEmailShell(title, innerHtml) {
  const safeTitle = escapeHtml(title);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
  <body style="margin:0;background:#f4f7fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
    <div style="display:none;max-height:0;overflow:hidden;color:transparent;opacity:0;">${safeTitle}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f7fb;padding:24px 10px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">
          <tr><td style="padding:20px 24px;background:#111827;color:#ffffff;">
            <div style="font-size:21px;font-weight:800;letter-spacing:.2px;">${BRAND_NAME}</div>
            <div style="font-size:12px;color:#d1d5db;margin-top:4px;">Account notification</div>
          </td></tr>
          <tr><td style="padding:24px;font-size:15px;line-height:1.62;color:#1f2937;">${innerHtml}</td></tr>
          <tr><td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e5e7eb;color:#64748b;font-size:12px;line-height:1.5;">
            You are receiving this message because your email address is attached to a ${BRAND_NAME} account. For help, reply to this email or contact <a href="mailto:${SUPPORT_EMAIL}" style="color:#2563eb;text-decoration:none;">${SUPPORT_EMAIL}</a>.
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body></html>`;
}




// Helper to get or initialize web portal settings
const SETTINGS_FILE = path.join(__dirname, 'portal-settings.json');
const DEFAULT_WELCOME_MSG = `Your ${BRAND_NAME} account has been created. Please keep these details private and contact support if you need help.`;

function getSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    }
  } catch (e) {
    console.error(e);
  }
  return { welcomeMessage: DEFAULT_WELCOME_MSG };
}

// ==================== BANDWIDTH DATA ACCOUNTING ENGINE ====================

// Fetch precise real-time iptables traffic counters for a specific user (robust exact match)
async function getUserBandwidth(username) {
  try {
    const uid = await execPromise(`id -u ${username}`).catch(() => null);
    if (!uid) return { upload: 0, download: 0, total: 0 };

    // Downlink (Data sent from server to client - OUTPUT rules)
    const iptablesOutput = await execPromise(`iptables -L OUTPUT -v -n -x || true`);
    let downloadBytes = 0;
    if (iptablesOutput) {
      const lines = iptablesOutput.split('\n');
      const regex = new RegExp(`owner\\s+UID\\s+match\\s+${uid}(\\s|$)`, 'i');
      for (const line of lines) {
        if (regex.test(line)) {
          const parts = line.trim().split(/\s+/);
          downloadBytes += parseInt(parts[1], 10) || 0;
        }
      }
    }

    // Uplink (Data received by server from client - INPUT rules)
    const iptablesInput = await execPromise(`iptables -L INPUT -v -n -x || true`);
    let uploadBytes = 0;
    if (iptablesInput) {
      const lines = iptablesInput.split('\n');
      const regex = new RegExp(`owner\\s+UID\\s+match\\s+${uid}(\\s|$)`, 'i');
      for (const line of lines) {
        if (regex.test(line)) {
          const parts = line.trim().split(/\s+/);
          uploadBytes += parseInt(parts[1], 10) || 0;
        }
      }
    }

    return {
      upload: uploadBytes,
      download: downloadBytes,
      total: uploadBytes + downloadBytes
    };
  } catch (e) {
    console.error('Bandwidth calculation error:', e);
    return { upload: 0, download: 0, total: 0 };
  }
}

// Fetch real-time bandwidth counters for all users in a single pass (highly optimized!)
async function getAllUsersBandwidth() {
  const bandwidthMap = {}; // uid -> { upload: 0, download: 0, total: 0 }

  try {
    // 1. Get all OUTPUT rules (Downlink / Download)
    const outputLines = await execPromise('iptables -L OUTPUT -v -n -x || true');
    if (outputLines) {
      const lines = outputLines.split('\n');
      for (const line of lines) {
        if (line.includes('owner UID match')) {
          const match = line.match(/owner\s+UID\s+match\s+(\d+)/i);
          if (match) {
            const uid = match[1];
            const parts = line.trim().split(/\s+/);
            const bytes = parseInt(parts[1], 10) || 0;
            if (!bandwidthMap[uid]) bandwidthMap[uid] = { upload: 0, download: 0, total: 0 };
            bandwidthMap[uid].download += bytes;
          }
        }
      }
    }

    // 2. Get all INPUT rules (Uplink / Upload)
    const inputLines = await execPromise('iptables -L INPUT -v -n -x || true');
    if (inputLines) {
      const lines = inputLines.split('\n');
      for (const line of lines) {
        if (line.includes('owner UID match')) {
          const match = line.match(/owner\s+UID\s+match\s+(\d+)/i);
          if (match) {
            const uid = match[1];
            const parts = line.trim().split(/\s+/);
            const bytes = parseInt(parts[1], 10) || 0;
            if (!bandwidthMap[uid]) bandwidthMap[uid] = { upload: 0, download: 0, total: 0 };
            bandwidthMap[uid].upload += bytes;
          }
        }
      }
    }

    // Compute totals
    for (const uid in bandwidthMap) {
      bandwidthMap[uid].total = bandwidthMap[uid].download + bandwidthMap[uid].upload;
    }
  } catch (err) {
    console.error('Error in getAllUsersBandwidth:', err);
  }

  return bandwidthMap;
}

// Background scheduler running every 5 minutes to audit and reset daily data usage
async function auditDailyBandwidth() {
  try {
    const usersRaw = await execPromise("cat /etc/passwd | grep 'home' | grep 'false' | grep -v 'syslog' | grep -v 'hwid' | grep -v 'token' | grep -v '::/' || true");
    if (!usersRaw) return;

    const lines = usersRaw.split('\n');
    const todayStr = new Date().toISOString().split('T')[0];

    for (const line of lines) {
      const username = line.split(':')[0];
      const expFile = path.join(__dirname, 'expiration', String(username));

      if (fs.existsSync(expFile)) {
        try {
          const raw = fs.readFileSync(expFile, 'utf8').trim();
          if (raw.startsWith('{')) {
            const data = JSON.parse(raw);
            const bandwidth = await getUserBandwidth(username);

            // Handle daily reset
            if (data.lastResetDate !== todayStr) {
              data.dailyBytes = 0;
              data.sent2GBWarningToday = false;
              data.lastResetDate = todayStr;
            } else {
              data.dailyBytes = bandwidth.total;
            }

            // Check if user has exceeded the 2GB daily limit threshold (2 * 1024 * 1024 * 1024 bytes)
            const LIMIT_2GB = 2147483648;
            if (data.dailyBytes >= LIMIT_2GB && !data.sent2GBWarningToday) {
              if (data.email && data.email.trim() !== '') {
                await sendClient2GBLimitWarning(username, data.email, data.dailyBytes);
                data.sent2GBWarningToday = true;
              }
            }

            fs.writeFileSync(expFile, JSON.stringify(data, null, 2));
          }
        } catch (e) {
          console.error(`Failed to audit bandwidth for user ${username}:`, e);
        }
      }
    }
  } catch (err) {
    console.error('Bandwidth auditor background error:', err);
  }
}

// Run audit check every 5 minutes
setInterval(auditDailyBandwidth, 5 * 60 * 1000);

// Helper to send 2GB Daily Limit Exceeded Warning Email
async function sendClient2GBLimitWarning(username, email, bytesUsed) {
  try {
    if (!shouldSendClientMail('daily-usage', email, username)) return;
    const usedGB = (bytesUsed / (1024 * 1024 * 1024)).toFixed(2);
    const alertHtml = maddixEmailShell(`${BRAND_NAME} account notice`, `
      <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(username)}</strong>,</p>
      <p style="margin:0 0 14px;">Your ${BRAND_NAME} account has reached today's fair-use data threshold.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;">
        <tr><td style="padding:12px 14px;color:#374151;">Usage recorded today</td><td style="padding:12px 14px;text-align:right;font-weight:700;color:#111827;">${escapeHtml(usedGB)} GB</td></tr>
      </table>
      <p style="margin:0 0 14px;color:#4b5563;">This notice is only to help you manage your account. If you need assistance, reply to this email.</p>
    `);

    await sendMaddixMail({
      to: email,
      subject: `${BRAND_NAME} account notice`,
      html: alertHtml,
      text: toPlain(alertHtml)
    });
    markClientMailSent('daily-usage', email, username);

    console.log(`Usage notice emailed to client: ${username} (${email})`);
  } catch (err) {
    console.error(`Failed to send usage notice to ${username}:`, err.message);
  }
}

// Helper to compile and send the expiration report email to Admin and reminders to Users
async function sendExpiryReport(isInstantDeploy = false) {
  try {
    const usersRaw = await execPromise("cat /etc/passwd | grep 'home' | grep 'false' | grep -v 'syslog' | grep -v 'hwid' | grep -v 'token' | grep -v '::/' || true");
    if (!usersRaw) return false;

    const lines = usersRaw.split('\n');
    const expiredUsers = [];
    const warningUsers = []; // Remaining with 5 days or less

    const now = Math.floor(Date.now() / 1000);

    for (const line of lines) {
      const parts = line.split(':');
      if (parts.length < 5) continue;
      
      const username = parts[0];
      const commentParts = parts[4].split(',');
      const limit = commentParts[0] || '1';
      const password = commentParts[1] || 'No password';

      let expTimestamp = null;
      let expDateString = 'N/A';
      let clientEmail = '';
      let clientPhone = '';
      
      const expFile = path.join(__dirname, 'expiration', String(username));
      if (fs.existsSync(expFile)) {
        try {
          const rawContent = fs.readFileSync(expFile, 'utf8').trim();
          if (rawContent.startsWith('{')) {
            const data = JSON.parse(rawContent);
            expTimestamp = data.expTimestamp;
            clientEmail = data.email || '';
            clientPhone = data.phone || '';
          } else {
            expTimestamp = parseInt(rawContent, 10);
          }
          expDateString = new Date(expTimestamp * 1000).toLocaleString();
        } catch (e) {
          console.error(e);
        }
      }

      if (!expTimestamp) {
        // Fallback to chage
        const chageRaw = await execPromise(`chage -l ${username} | sed -n '4p' | awk -F ': ' '{print $2}'`).catch(() => '');
        if (chageRaw) {
          expDateString = chageRaw;
          const expMs = Date.parse(chageRaw);
          if (!isNaN(expMs)) {
            expTimestamp = Math.floor(expMs / 1000);
          }
        }
      }

      if (expTimestamp) {
        const remainingSecs = expTimestamp - now;
        const userObj = { username, password, limit, expDate: expDateString, clientEmail, clientPhone };

        if (remainingSecs <= 0) {
          expiredUsers.push(userObj);

          // Send one final expiration notice for this exact expiration cycle.
          if (!isInstantDeploy && clientEmail && clientEmail.trim() !== '') {
            await sendClientExpiredEmail(username, clientEmail, expDateString, expTimestamp);
            await sleep(150);
          }
        } else if (remainingSecs <= 5 * 24 * 3600) {
          const daysLeft = Math.ceil(remainingSecs / 86400);
          userObj.daysLeft = daysLeft;
          warningUsers.push(userObj);

          // Send one reminder at 5, 4, 3, 2 and 1 days remaining.
          if (!isInstantDeploy && clientEmail && clientEmail.trim() !== '') {
            await sendClientReminderEmail(username, clientEmail, daysLeft, expDateString);
            await sleep(150);
          }
        }
      }
    }

    // Zero out all iptables counters daily at 6:00 AM EAT to start fresh
    await execPromise('iptables -Z').catch(console.error);

    // Build Email Body HTML for Admin Expiration Report
    let emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 20px; background: #0b0f19; color: #f3f4f6; border-radius: 12px; border: 1px solid #24314f;">
        <h2 style="text-align: center; color: #10b981; border-bottom: 2px solid #24314f; padding-bottom: 12px;">📊 UDP Custom Expiration Report</h2>
        <p style="font-size: 14px; color: #9ca3af; margin-top: 16px;">
          ${isInstantDeploy 
            ? '<strong>Delivery check completed.</strong> This verification email was sent from the local server.' 
            : 'This is your automated daily report generated at 6:00 AM East African Time (EAT).'}
        </p>
    `;

    // Expired Users Section
    emailHtml += `<h3 style="color: #ef4444; margin-top: 24px; border-bottom: 1px solid #24314f; padding-bottom: 6px;">❌ Expired Accounts (${expiredUsers.length})</h3>`;
    if (expiredUsers.length > 0) {
      emailHtml += `
        <table style="width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px;">
          <tr style="background: #151d30; color: #9ca3af;">
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Username</th>
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Password</th>
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Limit</th>
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Expired Date</th>
          </tr>
      `;
      expiredUsers.forEach(u => {
        emailHtml += `
          <tr>
            <td style="padding: 8px; border: 1px solid #24314f;"><strong>${u.username}</strong></td>
            <td style="padding: 8px; border: 1px solid #24314f;">${u.password}</td>
            <td style="padding: 8px; border: 1px solid #24314f;">${u.limit}</td>
            <td style="padding: 8px; border: 1px solid #24314f; color: #ef4444;">${u.expDate}</td>
          </tr>
        `;
      });
      emailHtml += `</table>`;
    } else {
      emailHtml += `<p style="color: #9ca3af; font-size: 13px; font-style: italic;">No expired accounts on the server.</p>`;
    }

    // Expiring Soon Section
    emailHtml += `<h3 style="color: #f59e0b; margin-top: 24px; border-bottom: 1px solid #24314f; padding-bottom: 6px;">⚠️ Expiring Within 5 Days (${warningUsers.length})</h3>`;
    if (warningUsers.length > 0) {
      emailHtml += `
        <table style="width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px;">
          <tr style="background: #151d30; color: #9ca3af;">
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Username</th>
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Password</th>
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Limit</th>
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Time Left</th>
            <th style="padding: 10px; text-align: left; border: 1px solid #24314f;">Expiry Date</th>
          </tr>
      `;
      warningUsers.forEach(u => {
        emailHtml += `
          <tr>
            <td style="padding: 8px; border: 1px solid #24314f;"><strong>${u.username}</strong></td>
            <td style="padding: 8px; border: 1px solid #24314f;">${u.password}</td>
            <td style="padding: 8px; border: 1px solid #24314f;">${u.limit}</td>
            <td style="padding: 8px; border: 1px solid #24314f; color: #f59e0b; font-weight: bold;">${u.daysLeft} days</td>
            <td style="padding: 8px; border: 1px solid #24314f;">${u.expDate}</td>
          </tr>
        `;
      });
      emailHtml += `</table>`;
    } else {
      emailHtml += `<p style="color: #9ca3af; font-size: 13px; font-style: italic;">No accounts are expiring within 5 days.</p>`;
    }

    emailHtml += `
        <div style="text-align: center; margin-top: 30px; font-size: 11px; color: #9ca3af; border-top: 1px dashed #24314f; padding-top: 12px;">
          ${BRAND_NAME} account reports generated by the server.
        </div>
      </div>
    `;

    // Send Email to Admin
    const subjectPrefix = isInstantDeploy ? `[${BRAND_NAME} check] ` : '';
    await sendMaddixMail({
      from: MAIL_FROM,
      to: ADMIN_EMAILS.length ? ADMIN_EMAILS : [SUPPORT_EMAIL].filter(Boolean),
      subject: `${subjectPrefix}${BRAND_NAME} account report: ${expiredUsers.length} expired | ${warningUsers.length} renewal reminders`,
      html: emailHtml,
      text: toPlain(emailHtml)
    });

    console.log('Daily account report sent successfully to', ADMIN_EMAILS.join(', ') || '(no recipients configured)');
    return true;
  } catch (err) {
    console.error('Error compiling or sending daily expiration report:', err);
    return false;
  }
}

// Helper to send individual client reminder email
async function sendClientReminderEmail(username, email, daysLeft, expDateString) {
  try {
    if (!shouldSendClientMail('renewal-reminder', email, `${username}:${daysLeft}`)) return;
    const clientHtml = maddixEmailShell(`${BRAND_NAME} renewal reminder`, `
      <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(username)}</strong>,</p>
      <p style="margin:0 0 14px;">This is a reminder that your ${BRAND_NAME} account is close to its renewal date.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;">
        <tr><td style="padding:10px 14px;color:#374151;">Profile name</td><td style="padding:10px 14px;text-align:right;font-weight:700;color:#111827;">${escapeHtml(username)}</td></tr>
        <tr><td style="padding:10px 14px;color:#374151;border-top:1px solid #e5e7eb;">Time remaining</td><td style="padding:10px 14px;text-align:right;font-weight:700;color:#92400e;border-top:1px solid #e5e7eb;">${escapeHtml(daysLeft)} day(s)</td></tr>
        <tr><td style="padding:10px 14px;color:#374151;border-top:1px solid #e5e7eb;">Renewal date</td><td style="padding:10px 14px;text-align:right;color:#111827;border-top:1px solid #e5e7eb;">${escapeHtml(expDateString)}</td></tr>
      </table>
      <p style="margin:0;color:#4b5563;">To renew or ask a question, reply to this email or contact <a href="mailto:${SUPPORT_EMAIL}" style="color:#2563eb;text-decoration:none;">${SUPPORT_EMAIL}</a>.</p>
    `);

    await sendMaddixMail({
      to: email,
      subject: `${BRAND_NAME} renewal reminder — ${daysLeft} day${Number(daysLeft) === 1 ? '' : 's'} remaining`,
      html: clientHtml,
      text: toPlain(clientHtml)
    });
    // Record success only after the local SMTP server accepts the message.
    markClientMailSent('renewal-reminder', email, `${username}:${daysLeft}`);

    console.log(`Renewal reminder emailed to client: ${username} (${email}) — ${daysLeft} day(s) remaining`);
  } catch (err) {
    console.error(`Failed to send reminder email to client ${username}:`, err.message);
  }
}

// Send exactly one final notice when an account reaches its expiration time.
async function sendClientExpiredEmail(username, email, expDateString, expTimestamp) {
  const uniqueKey = `${username}:${expTimestamp}`;
  try {
    if (!shouldSendClientMailOnce('account-expired', email, uniqueKey)) return;
    const clientHtml = maddixEmailShell(`${BRAND_NAME} account expired`, `
      <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(username)}</strong>,</p>
      <p style="margin:0 0 14px;">Your ${BRAND_NAME} account has now expired and needs renewal before it can be used again.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:#fff7ed;border:1px solid #fed7aa;border-radius:10px;">
        <tr><td style="padding:10px 14px;color:#7c2d12;">Profile name</td><td style="padding:10px 14px;text-align:right;font-weight:700;color:#7c2d12;">${escapeHtml(username)}</td></tr>
        <tr><td style="padding:10px 14px;color:#7c2d12;border-top:1px solid #fed7aa;">Status</td><td style="padding:10px 14px;text-align:right;font-weight:800;color:#b91c1c;border-top:1px solid #fed7aa;">EXPIRED</td></tr>
        <tr><td style="padding:10px 14px;color:#7c2d12;border-top:1px solid #fed7aa;">Expired at</td><td style="padding:10px 14px;text-align:right;color:#7c2d12;border-top:1px solid #fed7aa;">${escapeHtml(expDateString)}</td></tr>
      </table>
      <p style="margin:0;color:#4b5563;">To renew, reply to this email or contact <a href="mailto:${SUPPORT_EMAIL}" style="color:#2563eb;text-decoration:none;">${SUPPORT_EMAIL}</a>.</p>
    `);

    await sendMaddixMail({
      to: email,
      subject: `${BRAND_NAME} account expired — renewal required`,
      html: clientHtml,
      text: toPlain(clientHtml)
    });
    markClientMailSent('account-expired', email, uniqueKey);
    console.log(`Expiration notice emailed to client: ${username} (${email})`);
  } catch (err) {
    console.error(`Failed to send expiration notice to ${username}:`, err.message);
  }
}

// 🔥 INSTANT WELCOME EMAIL GENERATOR ON ACCOUNT CREATION & EDITING
async function sendClientWelcomeEmail(username, email, password, duration, limit, expDateString, serverIp) {
  try {
    const configSettings = getSettings();
    const welcomeText = configSettings.welcomeMessage || DEFAULT_WELCOME_MSG;

    const welcomeHtml = maddixEmailShell(`Your ${BRAND_NAME} account is ready`, `
      <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(username)}</strong>,</p>
      <p style="margin:0 0 14px;color:#374151;">${escapeHtml(welcomeText)}</p>
      <p style="margin:0 0 14px;color:#374151;">Your service profile has been created successfully.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;">
        <tr><td style="padding:10px 14px;color:#374151;">Profile name</td><td style="padding:10px 14px;text-align:right;font-weight:700;color:#111827;">${escapeHtml(username)}</td></tr>
        <tr><td style="padding:10px 14px;color:#374151;border-top:1px solid #e5e7eb;">Duration</td><td style="padding:10px 14px;text-align:right;color:#111827;border-top:1px solid #e5e7eb;">${escapeHtml(duration)}</td></tr>
        <tr><td style="padding:10px 14px;color:#374151;border-top:1px solid #e5e7eb;">Valid until</td><td style="padding:10px 14px;text-align:right;color:#111827;border-top:1px solid #e5e7eb;">${escapeHtml(expDateString)}</td></tr>
        <tr><td style="padding:10px 14px;color:#374151;border-top:1px solid #e5e7eb;">Connection limit</td><td style="padding:10px 14px;text-align:right;color:#111827;border-top:1px solid #e5e7eb;">${escapeHtml(limit)}</td></tr>
      </table>
      <p style="margin:16px 0 0;color:#4b5563;">For privacy and better delivery, connection details are not printed inside this email. Please use the ${BRAND_NAME} panel or contact support by replying to this email.</p>
    `);

    await sendMaddixMail({
      to: email,
      subject: `Your ${BRAND_NAME} account is ready`,
      html: welcomeHtml,
      text: toPlain(welcomeHtml)
    });

    console.log(`Welcome email successfully sent to client: ${username} (${email})`);
  } catch (err) {
    console.error(`Failed to send welcome email to client ${username}:`, err.message);
  }
}

// 🔥 INSTANT RENEWAL EMAIL CONFIRMATION GENERATOR
async function sendClientRenewalConfirmation(username, email, newExpDateString, serverIp) {
  try {
    const passwdLine = await execPromise(`getent passwd ${username}`).catch(() => '');
    if (!passwdLine) return;

    const parts = passwdLine.split(':');
    if (parts.length < 5) return;

    const commentParts = parts[4].split(',');
    const limit = commentParts[0] || '1';

    const renewalHtml = maddixEmailShell(`${BRAND_NAME} renewal confirmation`, `
      <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(username)}</strong>,</p>
      <p style="margin:0 0 14px;">Your service profile has been renewed successfully.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;">
        <tr><td style="padding:10px 14px;color:#374151;">Profile name</td><td style="padding:10px 14px;text-align:right;font-weight:700;color:#111827;">${escapeHtml(username)}</td></tr>
        <tr><td style="padding:10px 14px;color:#374151;border-top:1px solid #e5e7eb;">Valid until</td><td style="padding:10px 14px;text-align:right;color:#111827;border-top:1px solid #e5e7eb;">${escapeHtml(newExpDateString)}</td></tr>
        <tr><td style="padding:10px 14px;color:#374151;border-top:1px solid #e5e7eb;">Connection limit</td><td style="padding:10px 14px;text-align:right;color:#111827;border-top:1px solid #e5e7eb;">${escapeHtml(limit)}</td></tr>
      </table>
      <p style="margin:16px 0 0;color:#4b5563;">For privacy and better delivery, connection details are not printed inside this email. Please use the ${BRAND_NAME} panel or contact support by replying to this email.</p>
    `);

    await sendMaddixMail({
      to: email,
      subject: `${BRAND_NAME} renewal confirmation`,
      html: renewalHtml,
      text: toPlain(renewalHtml)
    });

    console.log(`Renewal confirmation email successfully sent to client: ${username} (${email})`);
  } catch (err) {
    console.error(`Failed to send renewal confirmation to ${username}:`, err.message);
  }
}

// Persistent daily scheduler. If the portal was offline at exactly 6:00 AM EAT,
// it catches up after restart instead of silently missing that day's reminders.
let expirySchedulerRunning = false;
async function runExpiryScheduler() {
  if (expirySchedulerRunning) return;
  const now = new Date();
  if (now.getUTCHours() < 3) return; // 6:00 AM East African Time

  const today = todayStamp();
  const state = readJson(MAIL_DELIVERY_STATE_FILE, {});
  if (state['scheduler:expiry-report'] === today) return;

  expirySchedulerRunning = true;
  try {
    const completed = await sendExpiryReport(false);
    if (completed) {
      const latestState = readJson(MAIL_DELIVERY_STATE_FILE, {});
      latestState['scheduler:expiry-report'] = today;
      pruneMailState(latestState);
      writeJson(MAIL_DELIVERY_STATE_FILE, latestState);
      console.log(`Expiration scheduler completed for ${today}`);
    }
  } catch (error) {
    console.error('Expiration scheduler failed:', error);
  } finally {
    expirySchedulerRunning = false;
  }
}
setTimeout(runExpiryScheduler, 5000);
setInterval(runExpiryScheduler, 60 * 1000); // Check every minute

// ==================== API ENDPOINTS ====================

// GET /api/settings - Fetch customizable portal settings
app.get('/api/settings', (req, res) => {
  res.json(getSettings());
});

// POST /api/settings - Update customizable portal settings
app.post('/api/settings', (req, res) => {
  try {
    const { welcomeMessage } = req.body;
    if (!welcomeMessage) return res.status(400).json({ error: 'Welcome message cannot be empty' });

    const configData = { welcomeMessage };
    fs.mkdirSync(__dirname, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(configData, null, 2));

    res.json({ message: 'Settings saved successfully!', settings: configData });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save settings: ' + err.message });
  }
});

// GET /api/users - List all UDP users (With Data Counters!)
app.get('/api/users', async (req, res) => {
  try {
    const usersRaw = await execPromise("cat /etc/passwd | grep 'home' | grep 'false' | grep -v 'syslog' | grep -v 'hwid' | grep -v 'token' | grep -v '::/' || true");
    if (!usersRaw) return res.json({ users: [] });

    // Fetch precise real-time bandwidth map for all users in one go
    const bandwidthMap = await getAllUsersBandwidth();
    const todayStr = new Date().toISOString().split('T')[0];

    const lines = usersRaw.split('\n');
    const users = [];

    for (const line of lines) {
      const parts = line.split(':');
      if (parts.length < 5) continue;
      
      const username = parts[0];
      const uid = parts[2]; // UID of the user from /etc/passwd
      const commentParts = parts[4].split(',');
      const limit = commentParts[0] || '1';
      const password = commentParts[1] || 'No password';

      const lockStatus = await execPromise(`passwd --status ${username} | cut -d ' ' -f2`).catch(() => 'P');
      const isBlocked = lockStatus !== 'P';

      let expDate = 'N/A';
      let remaining = 'Exp';
      let isExpired = false;
      let clientEmail = '';
      let clientPhone = '';
      let dailyBytes = 0;
      
      const expFile = path.join(__dirname, 'expiration', String(username));
      if (fs.existsSync(expFile)) {
        try {
          const rawContent = fs.readFileSync(expFile, 'utf8').trim();
          let expTimestamp;
          if (rawContent.startsWith('{')) {
            const data = JSON.parse(rawContent);
            expTimestamp = data.expTimestamp;
            clientEmail = data.email || '';
            clientPhone = data.phone || '';
            
            // Get live bandwidth from the pre-fetched map
            const liveBytes = (bandwidthMap[uid] && bandwidthMap[uid].total) || 0;

            // Sync with file
            if (data.lastResetDate !== todayStr) {
              data.dailyBytes = 0;
              data.sent2GBWarningToday = false;
              data.lastResetDate = todayStr;
            } else {
              data.dailyBytes = liveBytes;
            }
            
            dailyBytes = data.dailyBytes;
            fs.writeFileSync(expFile, JSON.stringify(data, null, 2));
          } else {
            expTimestamp = parseInt(rawContent, 10);
          }
          
          const now = Math.floor(Date.now() / 1000);
          expDate = new Date(expTimestamp * 1000).toLocaleString();
          
          if (now > expTimestamp) {
            isExpired = true;
          } else {
            const diff = expTimestamp - now;
            if (diff < 60) {
              remaining = `${diff}s`;
            } else if (diff < 3600) {
              remaining = `${Math.floor(diff / 60)}m`;
            } else if (diff < 86400) {
              remaining = `${Math.floor(diff / 3600)}h`;
            } else {
              remaining = `${Math.floor(diff / 86400)}d`;
            }
          }
        } catch (e) {
          console.error(e);
        }
      } else {
        const chageRaw = await execPromise(`chage -l ${username} | sed -n '4p' | awk -F ': ' '{print $2}'`).catch(() => '');
        if (chageRaw && chageRaw.trim() !== '') {
          expDate = chageRaw;
          const expMs = Date.parse(chageRaw);
          if (!isNaN(expMs)) {
            const now = Date.now();
            if (now > expMs) {
              isExpired = true;
            } else {
              remaining = `${Math.ceil((expMs - now) / (1000 * 60 * 60 * 24))}d`;
            }
          }
        }
      }

      // 🔥 AUTOMATED ON-THE-FLY IPTABLES RULE ASSURANCE FOR ALL USERS (Prevents empty 0.00 GB counts!)
      await execPromise(`iptables -C OUTPUT -m owner --uid-owner "${username}" -j ACCEPT 2>/dev/null || iptables -I OUTPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(() => {});
      await execPromise(`iptables -C INPUT -m owner --uid-owner "${username}" -j ACCEPT 2>/dev/null || iptables -I INPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(() => {});

      // Convert daily bytes used to dynamic formatted string (e.g. 15.50 MB or 1.25 GB)
      let formattedBytes = '';
      if (dailyBytes < 1048576) {
        // Less than 1 MB, show in KB
        formattedBytes = (dailyBytes / 1024).toFixed(2) + ' KB';
      } else if (dailyBytes < 1073741824) {
        // Less than 1 GB, show in MB
        formattedBytes = (dailyBytes / (1024 * 1024)).toFixed(2) + ' MB';
      } else {
        // 1 GB or more, show in GB
        formattedBytes = (dailyBytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
      }

      users.push({
        username,
        password,
        limit,
        expDate,
        remaining,
        isExpired,
        isBlocked,
        clientEmail,
        clientPhone,
        dailyUsage: formattedBytes,
        dailyBytes
      });
    }

    res.json({ users });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to retrieve users' });
  }
});

// POST /api/users - Create custom UDP User
app.post('/api/users', async (req, res) => {
  try {

    const targetServer = String((req.body && req.body.server) || '').trim();
    const { username, password, duration, limit, email, phone } = req.body;
    if (targetServer && targetServer !== 'local') {
      const tgt = getTargetServer(targetServer);
      if (!tgt) return res.status(400).json({ error: 'Unknown server selected' });
      if (!username || !password || !duration || !limit) return res.status(400).json({ error: 'All fields are required' });
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(String(username))) return res.status(400).json({ error: 'Invalid username format' });
      try {
        const rr = await runOnServer(tgt, ['create', username, password, duration, String(limit), email || '', phone || '']);
        if (rr.code === 3) return res.status(400).json({ error: 'Username already exists' });
        if (rr.code !== 0) return relayToServer(res, rr);
        if (email && String(email).trim() !== '') {
          const serverIp = tgt.host || 'your-server-ip';
          const expSecs0 = (parseInt(String(duration).match(/^\d+/)?.[0] || '30', 10)) * (String(duration).match(/[dhm]$/)?.[0] === 'h' ? 3600 : String(duration).match(/[dhm]$/)?.[0] === 'm' ? 60 : 86400);
          const expDateString = new Date((Math.floor(Date.now() / 1000) + expSecs0) * 1000).toLocaleString();
          sendClientWelcomeEmail(username, email, password, duration, limit, expDateString, serverIp).catch(console.error);
        }
        return res.status(201).json({ message: 'User created successfully', username, server: tgt.name });
      } catch (e) {
        return relayError(res, e);
      }
    }


    if (!username || !password || !duration || !limit) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    if (typeof username !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(username)) {
      return res.status(400).json({ error: 'Invalid username format' });
    }

    // Check the system account database without shell parsing. The previous
    // `&>` redirection was interpreted as a background operator by /bin/sh,
    // so every username could be misreported as already existing.
    const userExists = await new Promise((resolve, reject) => {
      execFile('/usr/bin/id', ['-u', '--', username], (error, stdout) => {
        if (!error) return resolve(stdout.trim().length > 0);
        if (error.code === 1) return resolve(false);
        reject(error);
      });
    });
    if (userExists) return res.status(400).json({ error: 'Username already exists' });

    const val = parseInt(duration.match(/^\d+/)?.[0] || '30', 10);
    const unit = duration.match(/[dhm]$/)?.[0] || 'd';
    
    let expSecs = 0;
    if (unit === 'd') expSecs = val * 86400;
    else if (unit === 'h') expSecs = val * 3600;
    else if (unit === 'm') expSecs = val * 60;

    const expTimestamp = Math.floor(Date.now() / 1000) + expSecs;
    const daysRounded = Math.ceil(expSecs / 86400);

    // Save high-precision custom metadata JSON (Includes Bandwidth Accounting!)
    const metadata = {
      expTimestamp,
      email: email || '',
      phone: phone || '',
      dailyBytes: 0,
      sent2GBWarningToday: false,
      lastResetDate: new Date().toISOString().split('T')[0]
    };
    fs.mkdirSync(__dirname, { recursive: true });
    fs.writeFileSync(path.join(__dirname, 'expiration', String(username)), JSON.stringify(metadata, null, 2));

    const validDate = await execPromise(`date '+%C%y-%m-%d' -d " +${daysRounded} days"`);

    await execPromise(`useradd -M -s /bin/false -e "${validDate}" -K PASS_MAX_DAYS=${daysRounded} -c "${limit},${password}" "${username}"`);
    await execPromise(`echo "${username}:${password}" | chpasswd`);

    // Setup active iptables rules to account for this user's traffic
    await execPromise(`iptables -I OUTPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(console.error);
    await execPromise(`iptables -I INPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(console.error);

    // 🔥 SEND WELCOME EMAIL IMMEDIATELY ON CREATION IF EMAIL IS SUPPLIED!
    if (email && email.trim() !== '') {
      const serverIp = req.headers.host?.split(':')[0] || 'your-server-ip';
      const expDateString = new Date(expTimestamp * 1000).toLocaleString();
      sendClientWelcomeEmail(username, email, password, duration, limit, expDateString, serverIp).catch(console.error);
    }

    res.status(201).json({ message: 'User created successfully', username });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// POST /api/users/update-details - Update client Email & Phone (For existing clients!)
app.post('/api/users/update-details', async (req, res) => {
  try {

    const targetServer = String((req.body && req.body.server) || '').trim();
    const { username, email, phone } = req.body;
    if (targetServer && targetServer !== 'local') {
      const tgt = getTargetServer(targetServer);
      if (!tgt) return res.status(400).json({ error: 'Unknown server selected' });
      if (!username) return res.status(400).json({ error: 'Username is required' });
      try {
        const rr = await runOnServer(tgt, ['update-details', username, email || '', phone || '']);
        if (rr.code !== 0) return relayToServer(res, rr);
        return res.json({ message: 'User details updated successfully!', username, email, phone, server: tgt.name });
      } catch (e) {
        return relayError(res, e);
      }
    }

    if (!username) return res.status(400).json({ error: 'Username is required' });

    const existingRaw = await execPromise(`id -u ${username} 2>/dev/null; true`).catch(() => '');
    const existsOnSystem = String(existingRaw || '').trim().split('\n')[0].trim().length > 0;
    if (!existsOnSystem) return res.status(404).json({ error: 'User not found on the system' });

    let expTimestamp = Math.floor(Date.now() / 1000) + (30 * 86400); // default 30 days fallback
    let currentDailyBytes = 0;
    let currentWarningToday = false;
    let currentResetDate = new Date().toISOString().split('T')[0];

    const expFile = path.join(__dirname, 'expiration', String(username));

    if (fs.existsSync(expFile)) {
      try {
        const rawContent = fs.readFileSync(expFile, 'utf8').trim();
        if (rawContent.startsWith('{')) {
          const data = JSON.parse(rawContent);
          expTimestamp = data.expTimestamp;
          currentDailyBytes = data.dailyBytes || 0;
          currentWarningToday = data.sent2GBWarningToday || false;
          currentResetDate = data.lastResetDate || currentResetDate;
        } else {
          expTimestamp = parseInt(rawContent, 10) || expTimestamp;
        }
      } catch (e) {}
    } else {
      const chageRaw = await execPromise(`chage -l ${username} | sed -n '4p' | awk -F ': ' '{print $2}'`).catch(() => '');
      if (chageRaw) {
        const expMs = Date.parse(chageRaw);
        if (!isNaN(expMs)) {
          expTimestamp = Math.floor(expMs / 1000);
        }
      }
    }

    // Save updated metadata JSON (Preserving Bandwidth Statistics!)
    const metadata = {
      expTimestamp,
      email: email || '',
      phone: phone || '',
      dailyBytes: currentDailyBytes,
      sent2GBWarningToday: currentWarningToday,
      lastResetDate: currentResetDate
    };
    fs.mkdirSync(path.join(__dirname, 'expiration'), { recursive: true });
    fs.writeFileSync(expFile, JSON.stringify(metadata, null, 2));

    // Ensure they have iptables accounting rules bound
    await execPromise(`iptables -C OUTPUT -m owner --uid-owner "${username}" -j ACCEPT 2>/dev/null || iptables -I OUTPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(() => {});
    await execPromise(`iptables -C INPUT -m owner --uid-owner "${username}" -j ACCEPT 2>/dev/null || iptables -I INPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(() => {});

    // 🔥 INSTANT WELCOME EMAIL TRIGGER ON DETAILS EDIT (If email is newly populated!)
    if (email && email.trim() !== '') {
      const passwdLine = await execPromise(`cat /etc/passwd | grep "^${username}:" || true`);
      if (passwdLine) {
        const parts = passwdLine.split(':');
        if (parts.length >= 5) {
          const commentParts = parts[4].split(',');
          const limit = commentParts[0] || '1';
          const password = commentParts[1] || 'No password';
          
          const serverIp = req.headers.host?.split(':')[0] || 'your-server-ip';
          const expDateString = new Date(expTimestamp * 1000).toLocaleString();
          
          let durationString = 'Active Plan';
          const diff = expTimestamp - Math.floor(Date.now() / 1000);
          if (diff > 0) {
            durationString = `${Math.ceil(diff / 86400)} Days`;
          }

          sendClientWelcomeEmail(username, email, password, durationString, limit, expDateString, serverIp).catch(console.error);
        }
      }
    }

    res.json({ message: 'User details updated successfully!', username, email, phone });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update user details' });
  }
});

// POST /api/users/renew - Renew user expiration (Includes Instant Email Confirmation!)
app.post('/api/users/renew', async (req, res) => {
  try {

    const targetServer = String((req.body && req.body.server) || '').trim();
    const { username, duration } = req.body;
    if (targetServer && targetServer !== 'local') {
      const tgt = getTargetServer(targetServer);
      if (!tgt) return res.status(400).json({ error: 'Unknown server selected' });
      if (!username || !duration) return res.status(400).json({ error: 'Username and duration are required' });
      try {
        const rr = await runOnServer(tgt, ['renew', username, duration]);
        if (rr.code !== 0) return relayToServer(res, rr);
        return res.json({ message: 'User renewed successfully', output: String(rr.out || '').trim(), server: tgt.name });
      } catch (e) {
        return relayError(res, e);
      }
    }


    if (!username || !duration) return res.status(400).json({ error: 'Username and duration are required' });

    const val = parseInt(duration.match(/^\d+/)?.[0] || '30', 10);
    const unit = duration.match(/[dhm]$/)?.[0] || 'd';
    
    let expSecs = 0;
    if (unit === 'd') expSecs = val * 86400;
    else if (unit === 'h') expSecs = val * 3600;
    else if (unit === 'm') expSecs = val * 60;

    let startTimestamp = Math.floor(Date.now() / 1000);
    let currentEmail = '';
    let currentPhone = '';
    let currentDailyBytes = 0;
    let currentWarningToday = false;
    let currentResetDate = new Date().toISOString().split('T')[0];

    const expFile = path.join(__dirname, 'expiration', String(username));
    if (fs.existsSync(expFile)) {
      try {
        const rawContent = fs.readFileSync(expFile, 'utf8').trim();
        if (rawContent.startsWith('{')) {
          const data = JSON.parse(rawContent);
          const currentExpTs = data.expTimestamp;
          currentEmail = data.email || '';
          currentPhone = data.phone || '';
          currentDailyBytes = data.dailyBytes || 0;
          currentWarningToday = data.sent2GBWarningToday || false;
          currentResetDate = data.lastResetDate || currentResetDate;
          if (currentExpTs > startTimestamp) {
            startTimestamp = currentExpTs;
          }
        } else {
          const currentExpTs = parseInt(rawContent, 10);
          if (currentExpTs > startTimestamp) {
            startTimestamp = currentExpTs;
          }
        }
      } catch (e) {
        console.error(e);
      }
    }

    const expTimestamp = startTimestamp + expSecs;
    const metadata = {
      expTimestamp,
      email: currentEmail,
      phone: currentPhone,
      dailyBytes: currentDailyBytes,
      sent2GBWarningToday: currentWarningToday,
      lastResetDate: currentResetDate
    };
    fs.mkdirSync(path.join(__dirname, 'expiration'), { recursive: true });
    fs.writeFileSync(expFile, JSON.stringify(metadata, null, 2));

    const remainingSecs = expTimestamp - Math.floor(Date.now() / 1000);
    const daysRounded = Math.ceil(remainingSecs / 86400);
    const validDate = await execPromise(`date '+%C%y-%m-%d' -d " +${daysRounded} days"`);

    await execPromise(`chage -E "${validDate}" "${username}"`);

    const newExpDateString = new Date(expTimestamp * 1000).toLocaleString();

    // 🔥 SEND RENEWAL CONFIRMATION EMAIL IMMEDIATELY IF CLIENT EMAIL IS FILLED!
    if (currentEmail && currentEmail.trim() !== '') {
      const serverIp = req.headers.host?.split(':')[0] || 'your-server-ip';
      sendClientRenewalConfirmation(username, currentEmail, newExpDateString, serverIp).catch(console.error);
    }

    res.json({ message: 'User renewed successfully', expDate: newExpDateString });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to renew user' });
  }
});

// POST /api/admin/broadcast - Send custom email broadcast announcement to all active clients!
app.post('/api/admin/broadcast', async (req, res) => {
  try {
    const { subject, message } = req.body;
    if (!subject || !message) return res.status(400).json({ error: 'Subject and message are required' });
    const safeSubject = String(subject).replace(/[\r\n]+/g, ' ').slice(0, 120);
    const safeMessageHtml = escapeHtml(message).replace(/\n/g, '<br>');

    const usersRaw = await execPromise("cat /etc/passwd | grep 'home' | grep 'false' | grep -v 'syslog' | grep -v 'hwid' | grep -v 'token' | grep -v '::/' || true");
    if (!usersRaw) return res.json({ message: 'No users found on the system to broadcast' });

    const lines = usersRaw.split('\n');
    let emailCount = 0;

    for (const line of lines) {
      const username = line.split(':')[0];
      const expFile = path.join(__dirname, 'expiration', String(username));

      if (fs.existsSync(expFile)) {
        try {
          const raw = fs.readFileSync(expFile, 'utf8').trim();
          if (raw.startsWith('{')) {
            const data = JSON.parse(raw);
            const clientEmail = data.email;

            if (clientEmail && clientEmail.trim() !== '') {
              const broadcastHtml = maddixEmailShell(`${BRAND_NAME} update`, `
                <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(username)}</strong>,</p>
                <div style="font-size:15px;line-height:1.6;color:#374151;">${safeMessageHtml}</div>
              `);

              await sendMaddixMail({
                from: MAIL_FROM,
                to: clientEmail,
                subject: safeSubject,
                html: broadcastHtml,
      text: toPlain(broadcastHtml)
              });
              emailCount++;
              await sleep(1500);
            }
          }
        } catch (e) {
          console.error(`Failed to send broadcast email to ${username}:`, e);
        }
      }
    }

    res.json({ message: `Broadcast successfully delivered to ${emailCount} active client emails!` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to complete broadcast operations' });
  }
});

// GET /api/servers - all servers + live status
app.get('/api/servers', async (req, res) => {
  const reg = readServerRegistry();
  const out = await Promise.all(reg.map(async s => {
    try {
      const r = await runOnServer(s, ['ping']);
      return { ...s, status: r.code === 0 && String(r.out).startsWith('OK') ? 'online' : 'agent-error', detail: String(r.out || r.err).trim(), password: undefined, keyFile: undefined };
    } catch (e) {
      return { ...s, status: 'offline', detail: (e && e.message) || 'unreachable', password: undefined, keyFile: undefined };
    }
  }));
  const reg2 = readRegistryRaw();
  const pending = (reg2.pending || []).filter(p => !p.expires_at || p.expires_at > Date.now())
    .map(p => ({ name: p.name, created_at: p.created_at, expires_at: p.expires_at, token_hint: String(p.token).slice(0, 6) + '…' }));
  res.json({ servers: out, pending });
});

// Read per-uid iptables byte counters for a given server (local or remote) for usage display.
async function getServerBandwidth(server) {
  const bwMap = {};
  const parse = (out) => {
    for (const line of String(out || '').split('\n')) {
      if (!line.includes('owner UID match')) continue;
      const m = line.match(/owner\s+UID\s+match\s+(\d+)/i);
      if (!m) continue;
      const parts = line.trim().split(/\s+/);
      const bytes = parseInt(parts[1], 10) || 0;
      const uid = m[1];
      if (!bwMap[uid]) bwMap[uid] = { total: 0, upload: 0, download: 0 };
      bwMap[uid].total += bytes;
    }
  };
  if (server.local) {
    parse(await execPromise('iptables -L OUTPUT -v -n -x || true'));
    parse(await execPromise('iptables -L INPUT -v -n -x || true'));
  } else {
    const rr = await runOnServerRaw(server, 'iptables -L OUTPUT -v -n -x; iptables -L INPUT -v -n -x');
    parse(rr.out);
  }
  return bwMap;
}

// Run a raw shell command (not udp-agent) on a server.
function runOnServerRaw(server, shellCmd) {
  if (server.local) {
    return new Promise(resolve => {
      exec(shellCmd, { timeout: 30000 }, (error, stdout) => resolve({ out: String(stdout || ''), code: error ? 1 : 0 }));
    });
  }
  return loadSsh().then(sshMod => new Promise((resolve, reject) => {
    const conn = new sshMod.Client();
    let settled = false;
    const done = v => { if (!settled) { settled = true; try { conn.end(); } catch (e) {} resolve(v); } };
    const fail = e => { if (!settled) { settled = true; try { conn.end(); } catch (x) {} reject(e); } };
    conn.on('ready', () => {
      conn.exec(shellCmd, (err, stream) => {
        if (err) return fail(err);
        let out = '';
        stream.on('data', d => { out += d; });
        stream.stderr.on('data', () => {});
        stream.on('close', code => done({ out, code: code == null ? 0 : code }));
      });
    });
    conn.on('error', fail);
    const opts = { host: server.host, port: server.port || 22, username: server.username || 'root', readyTimeout: 7000 };
    if (server.password) opts.password = server.password;
    if (server.keyFile) { try { opts.privateKey = fs.readFileSync(server.keyFile); } catch (e) { return fail(e); } }
    try { conn.connect(opts); } catch (e) { fail(e); }
  }));
}

// GET /api/users/all - merged client list from every server
// ==================== /api/users/all : parallel + cached + usage merged ====================
const USERS_ALL_TTL = 60000;
let usersAllCache = { ts: 0, data: null };
let usersAllInFlight = null;
let usersAllLastRequest = 0;

const serverFastFail = new Map(); // serverId -> epoch ms of last handshake failure
function fastFailWindow(id) {
  const t = serverFastFail.get(id);
  return t && (Date.now() - t) < 10 * 60 * 1000;
}

function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error((label || 'operation') + ' timed out after ' + Math.round(ms / 1000) + 's')), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function fmtBytesJs(b) {
  b = Number(b) || 0;
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  if (b >= 1048576) return (b / 1048576).toFixed(2) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(2) + ' KB';
  return b + ' B';
}

// Query one server: client list from udp-agent + per-client bytes from udp-usage.
async function collectFromServer(s) {
  const result = { status: null, users: [] };
  const known = fastFailWindow(s.id);
  let r;
  try {
    r = await withTimeout(runOnServer(s, ['list']), known ? 4500 : 9000, s.name);
    serverFastFail.delete(s.id);
  } catch (e) {
    const msg = (e && e.message) || 'unreachable';
    if (/timed out|handshake|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i.test(msg)) serverFastFail.set(s.id, Date.now());
    result.status = { id: s.id, name: s.name, host: s.host, status: 'offline', error: msg };
    return result;
  }
  if (r.code !== 0) {
    result.status = { id: s.id, name: s.name, host: s.host, status: 'error', error: String(r.err || r.out).trim() };
    return result;
  }

  // Usage map (username -> {day_bytes,total_bytes}) - failures never block the client list.
  let usageMap = {};
  try {
    const u = await withTimeout(
      runOnServerRaw(s, 'UDP_UNIT=udp-custom /usr/local/bin/udp-usage report --json 2>/dev/null || true'),
      9000, s.name + ' usage');
    const parsed = JSON.parse(String(u.out || '{}'));
    (parsed.clients || []).forEach(c => { if (c && c.username) usageMap[c.username] = c; });
    result.usageOk = true;
  } catch (e) {
    result.usageOk = false;
  }

  let count = 0;
  for (const line of String(r.out || '').split('\n')) {
    if (!line.startsWith('USER|')) continue;
    const p = line.trim().split('|');
    const username = p[1];
    if (!username) continue;
    let meta = {};
    try { meta = JSON.parse(p[7] || '{}'); } catch (e) { meta = {}; }
    const limit = p[3] || '1';
    const password = p[4] || '';
    const locked = p[5] || 'P';
    const expRaw = p[6] || '';
    let expDate = expRaw;
    let isExpired = false;
    if (meta.expTimestamp) {
      expDate = new Date(meta.expTimestamp * 1000).toLocaleString();
      isExpired = Math.floor(Date.now() / 1000) > meta.expTimestamp;
    } else if (expRaw && expRaw !== 'never') {
      const ms = Date.parse(expRaw);
      if (!isNaN(ms)) { expDate = new Date(ms).toLocaleString(); isExpired = Date.now() > ms; }
    }
    let remaining = 'Exp';
    if (meta.expTimestamp && !isExpired) {
      const diff = meta.expTimestamp - Math.floor(Date.now() / 1000);
      if (diff < 60) remaining = `${diff}s`;
      else if (diff < 3600) remaining = `${Math.floor(diff / 60)}m`;
      else if (diff < 86400) remaining = `${Math.floor(diff / 3600)}h`;
      else remaining = `${Math.floor(diff / 86400)}d`;
    } else if (!meta.expTimestamp && !isExpired && expRaw && expRaw !== 'never') {
      const ms = Date.parse(expRaw);
      if (!isNaN(ms)) remaining = `${Math.ceil((ms - Date.now()) / (1000 * 60 * 60 * 24))}d`;
    }

    const live = usageMap[username] || null;
    const dayBytes = live ? Number(live.day_bytes || 0) : 0;
    const totalBytes = live ? Number(live.total_bytes || 0) : 0;

    let expTimestampOut = meta.expTimestamp || 0;
    if (!expTimestampOut && expRaw && expRaw !== 'never') {
      const ms = Date.parse(expRaw);
      if (!isNaN(ms)) expTimestampOut = Math.floor(ms / 1000);
    }

    result.users.push({
      username, limit, password,
      serverId: s.id, serverName: s.name, serverHost: s.host, serverLocal: !!s.local,
      isBlocked: locked !== 'P', isExpired,
      expTimestamp: expTimestampOut,
      remaining,
      dailyUsage: fmtBytesJs(dayBytes),
      dailyBytes: dayBytes,
      expDate: expDate || 'N/A',
      clientEmail: meta.email || '', clientPhone: meta.phone || '',
      // inline usage so the browser needs only ONE request
      usage: live ? {
        day_bytes: dayBytes, total_bytes: totalBytes,
        day_down: Number(live.day_down || 0), day_up: Number(live.day_up || 0),
        total_down: Number(live.total_down || 0), total_up: Number(live.total_up || 0),
        ips: live.ips || [], last_seen: live.last_seen || null
      } : { day_bytes: 0, total_bytes: 0, day_down: 0, day_up: 0, total_down: 0, total_up: 0, ips: [], last_seen: null }
    });
    count++;
  }
  result.status = { id: s.id, name: s.name, host: s.host, status: 'online', count, usage: result.usageOk !== false };
  return result;
}

async function buildUsersAll() {
  const reg = readServerRegistry();
  const settled = await Promise.allSettled(reg.map(s => collectFromServer(s)));
  const merged = [];
  const statuses = [];
  settled.forEach((r, i) => {
    const s = reg[i];
    if (r.status === 'fulfilled') {
      merged.push.apply(merged, r.value.users);
      statuses.push(r.value.status);
    } else {
      statuses.push({ id: s.id, name: s.name, host: s.host, status: 'offline', error: (r.reason && r.reason.message) || 'unreachable' });
    }
  });
  return { users: merged, servers: statuses, builtAt: Date.now() };
}

app.get('/api/users/all', async (req, res) => {
  usersAllLastRequest = Date.now();
  const forceFresh = String(req.query.fresh || '') === '1';
  const age = Date.now() - usersAllCache.ts;
  // Fresh cache -> answer immediately.
  if (!forceFresh && usersAllCache.data && age < USERS_ALL_TTL) {
    res.type('application/json');
    return res.send(JSON.stringify(Object.assign({}, usersAllCache.data, { cached: true, age: Math.round(age / 1000) })));
  }
  // Moderately old cache -> answer immediately, refresh in the background.
  if (!forceFresh && usersAllCache.data && age < 15 * 60 * 1000) {
    if (!usersAllInFlight) {
      usersAllInFlight = buildUsersAll()
        .then(d => { usersAllCache = { ts: Date.now(), data: d }; })
        .catch(() => {})
        .finally(() => { usersAllInFlight = null; });
    }
    res.type('application/json');
    return res.send(JSON.stringify(Object.assign({}, usersAllCache.data, { cached: true, refreshing: true, age: Math.round(age / 1000) })));
  }
  try {
    if (!usersAllInFlight) {
      usersAllInFlight = buildUsersAll().finally(() => { usersAllInFlight = null; });
    }
    const data = await usersAllInFlight;
    usersAllCache = { ts: Date.now(), data };
    res.type('application/json');
    return res.send(JSON.stringify(Object.assign({}, data, { cached: false, age: 0 })));
  } catch (e) {
    console.error('users/all failed:', e && e.message || e);
    if (usersAllCache.data) {
      res.type('application/json');
      return res.send(JSON.stringify(Object.assign({}, usersAllCache.data, { cached: true, stale: true, age: Math.round((Date.now() - usersAllCache.ts) / 1000) })));
    }
    return res.status(502).json({ error: 'Could not reach any server: ' + ((e && e.message) || e), users: [], servers: [] });
  }
});

// Keep the cache warm so real page loads are instant (only while the portal is in use).
setTimeout(() => {
  if (!usersAllInFlight) {
    usersAllInFlight = buildUsersAll()
      .then(d => { usersAllCache = { ts: Date.now(), data: d }; console.log('users/all warm:', d.users.length, 'clients'); })
      .catch(e => console.log('users/all warm failed:', e && e.message))
      .finally(() => { usersAllInFlight = null; });
  }
}, 4000);

const warmTimer = setInterval(() => {
  const idle = Date.now() - usersAllLastRequest;
  const stale = Date.now() - usersAllCache.ts >= USERS_ALL_TTL;
  if (idle < 15 * 60 * 1000 && stale && !usersAllInFlight) {
    usersAllInFlight = buildUsersAll()
      .then(d => { usersAllCache = { ts: Date.now(), data: d }; })
      .catch(() => {})
      .finally(() => { usersAllInFlight = null; });
  }
}, 30000);
if (warmTimer.unref) warmTimer.unref();

// POST /api/users/move - move a client from one server to another
app.post('/api/users/move', async (req, res) => {
  try {
    const { username } = req.body || {};
    const fromId = String((req.body || {}).from || 'local').trim();
    const toId = String((req.body || {}).to || '').trim();
    if (!username || !toId) return res.status(400).json({ error: 'username and destination server are required' });
    if (fromId === toId) return res.status(400).json({ error: 'Source and destination are the same server' });
    const from = getTargetServer(fromId);
    const to = getTargetServer(toId);
    if (!from || !to) return res.status(400).json({ error: 'Unknown server selected' });

    const ls = await runOnServer(from, ['list']);
    if (ls.code !== 0) return relayToServer(res, ls);
    let row = null;
    for (const line of String(ls.out || '').split('\n')) {
      if (line.startsWith('USER|') && line.split('|')[1] === username) row = line.trim();
    }
    if (!row) return res.status(404).json({ error: 'Client not found on ' + from.name });
    const p = row.split('|');
    const limit = p[3] || '1';
    const password = p[4] || '';
    let meta = {};
    try { meta = JSON.parse(p[7] || '{}'); } catch (e) { meta = {}; }
    if (!meta.expTimestamp) return res.status(400).json({ error: 'Client has no expiry data; renew them first' });
    let remainSecs = meta.expTimestamp - Math.floor(Date.now() / 1000);
    if (remainSecs < 60) remainSecs = 60;
    const duration = Math.max(1, Math.ceil(remainSecs / 86400)) + 'd';

    const cr = await runOnServer(to, ['create', username, password, duration, String(limit), meta.email || '', meta.phone || '']);
    if (cr.code === 3) return res.status(409).json({ error: 'A client with that username already exists on ' + to.name });
    if (cr.code !== 0) return relayToServer(res, cr);
    const dl = await runOnServer(from, ['delete', username]);
    if (dl.code !== 0) {
      return res.status(500).json({ error: 'Created on ' + to.name + ' but failed to remove from ' + from.name + ': ' + String(dl.err || dl.out).trim() });
    }
    res.json({ message: `Client moved from ${from.name} to ${to.name}`, username, from: from.name, to: to.name });
  } catch (e) {
    return relayError(res, e);
  }
});

// POST /api/users/block - Toggle block/unlock status
app.post('/api/users/block', async (req, res) => {
  try {

    const targetServer = String((req.body && req.body.server) || '').trim();
    const { username } = req.body;
    if (targetServer && targetServer !== 'local') {
      const tgt = getTargetServer(targetServer);
      if (!tgt) return res.status(400).json({ error: 'Unknown server selected' });
      if (!username) return res.status(400).json({ error: 'Username is required' });
      try {
        const listRes = await runOnServer(tgt, ['list']);
        if (listRes.code !== 0) return relayToServer(res, listRes);
        let row = null;
        for (const line of String(listRes.out || '').split('\n')) {
          if (line.startsWith('USER|') && line.split('|')[1] === username) row = line.trim();
        }
        if (!row) return res.status(404).json({ error: 'User not found on ' + tgt.name });
        const parts = row.split('|');
        const isBlocked = (parts[5] || 'P') !== 'P';
        const rr = await runOnServer(tgt, [isBlocked ? 'unblock' : 'block', username]);
        if (rr.code !== 0) return relayToServer(res, rr);
        return res.json({ message: isBlocked ? 'User unlocked successfully' : 'User blocked successfully', isBlocked: !isBlocked, server: tgt.name });
      } catch (e) {
        return relayError(res, e);
      }
    }

    if (!username) return res.status(400).json({ error: 'Username is required' });

    const lockStatus = await execPromise(`passwd --status ${username} | cut -d ' ' -f2`).catch(() => 'P');
    const isBlocked = lockStatus !== 'P';

    if (isBlocked) {
      await execPromise(`usermod -U ${username}`);
      res.json({ message: 'User unlocked successfully', isBlocked: false });
    } else {
      await execPromise(`pkill -9 -u ${username}`).catch(() => {});
      await execPromise(`usermod -L ${username}`);
      res.json({ message: 'User blocked and disconnected successfully', isBlocked: true });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to toggle block status' });
  }
});

// DELETE /api/users/:username - Delete user permanently
app.delete('/api/users/:username', async (req, res) => {
  try {

    const { username } = req.params;
    const targetServer = String(req.query.server || '').trim();
    if (targetServer && targetServer !== 'local') {
      const tgt = getTargetServer(targetServer);
      if (!tgt) return res.status(400).json({ error: 'Unknown server selected' });
      try {
        const rr = await runOnServer(tgt, ['delete', username]);
        if (rr.code === 3) return res.status(404).json({ error: 'User not found on ' + tgt.name });
        if (rr.code !== 0) return relayToServer(res, rr);
        return res.json({ message: 'User deleted permanently', server: tgt.name });
      } catch (e) {
        return relayError(res, e);
      }
    }

    
    await execPromise(`pkill -9 -u ${username}`).catch(() => {});
    await execPromise(`userdel --force ${username}`);
    
    const expFile = path.join(__dirname, 'expiration', String(username));
    if (fs.existsSync(expFile)) {
      fs.unlinkSync(expFile);
    }

    // Clean iptables rules for this user
    await execPromise(`iptables -D OUTPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(() => {});
    await execPromise(`iptables -D INPUT -m owner --uid-owner "${username}" -j ACCEPT`).catch(() => {});

    res.json({ message: 'User deleted permanently' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// POST /api/admin/send-test-email - Trigger manual SMTP verification email instantly
app.post('/api/admin/send-test-email', async (req, res) => {
  try {
    await sendExpiryReport(true);
    res.json({ message: `Test verification email compiled and dispatched to ${ADMIN_EMAILS.join(', ') || '(no admin emails configured)'}!` });
  } catch (err) {
    res.status(500).json({ error: 'Failed to dispatch test email: ' + err.message });
  }
});



app.get('/api/app/ads', (req, res) => {
  const trigger = String(req.query.trigger || 'any');
  const ads = activeAds().filter(a => !a.trigger || a.trigger === 'any' || a.trigger === trigger);
  res.json({ ok: true, clientId: String(req.query.clientId || ''), trigger, ads });
});

// ==================== MOBILE APP CONTROL FROM PORTAL ====================
app.get('/api/admin/app-control', (req, res) => {
  res.json({
    app: readJson(APP_STATE_FILE, defaultAppState()),
    clients: readJson(APP_CLIENTS_FILE, {}),
    notifications: readJson(APP_NOTIFICATIONS_FILE, [])
  });
});
app.post('/api/admin/app-version', (req, res) => {
  const state = readJson(APP_STATE_FILE, defaultAppState());
  state.versionCode = Math.max(1, parseInt(req.body.versionCode || state.versionCode, 10));
  state.versionName = String(req.body.versionName || state.versionName);
  state.apkUrl = String(req.body.apkUrl || state.apkUrl || '');
  state.releaseNotes = String(req.body.releaseNotes || state.releaseNotes || '');
  state.updatedAt = new Date().toISOString();
  writeJson(APP_STATE_FILE, state);
  res.json({ ok: true, app: state });
});
app.post('/api/admin/app-notification', (req, res) => {
  const list = readJson(APP_NOTIFICATIONS_FILE, []);
  const n = { id: crypto.randomBytes(8).toString('hex'), title: String(req.body.title || `${BRAND_NAME} notice`).slice(0,80), message: String(req.body.message || '').slice(0,500), enabled: true, createdAt: new Date().toISOString(), expiresAt: String(req.body.expiresAt || '') };
  list.push(n); writeJson(APP_NOTIFICATIONS_FILE, list);
  res.json({ ok: true, notification: n });
});
app.post('/api/admin/app-notifications-clear', (req, res) => { writeJson(APP_NOTIFICATIONS_FILE, []); res.json({ ok: true }); });


app.get('/api/admin/app-ads', (req, res) => res.json({ ok: true, ads: readJson(APP_ADS_FILE, []) }));
app.post('/api/admin/app-ad', (req, res) => {
  const list = readJson(APP_ADS_FILE, []);
  const ad = {
    id: crypto.randomBytes(8).toString('hex'),
    title: String(req.body.title || `${BRAND_NAME} advert`).slice(0,80),
    message: String(req.body.message || '').slice(0,500),
    mediaUrl: String(req.body.mediaUrl || '').slice(0,500),
    mediaType: String(req.body.mediaType || 'image'),
    linkUrl: String(req.body.linkUrl || '').slice(0,500),
    buttonText: String(req.body.buttonText || 'Open').slice(0,40),
    frequencyCount: Math.max(1, Math.min(50, parseInt(req.body.frequencyCount || '1', 10))),
    frequencyPeriod: String(req.body.frequencyPeriod || 'day'),
    trigger: String(req.body.trigger || 'any'),
    enabled: true,
    createdAt: new Date().toISOString(),
    expiresAt: String(req.body.expiresAt || '')
  };
  list.push(ad); writeJson(APP_ADS_FILE, list); res.json({ ok: true, ad });
});
app.post('/api/admin/app-ads-clear', (req, res) => { writeJson(APP_ADS_FILE, []); res.json({ ok: true }); });


app.put('/api/admin/app-ad/:id', (req, res) => {
  const list = readJson(APP_ADS_FILE, []);
  const ad = list.find(a => a.id === req.params.id);
  if (!ad) return res.status(404).json({ ok: false, error: 'Ad not found' });
  ad.title = String(req.body.title ?? ad.title ?? `${BRAND_NAME} advert`).slice(0,80);
  ad.message = String(req.body.message ?? ad.message ?? '').slice(0,500);
  ad.mediaUrl = String(req.body.mediaUrl ?? ad.mediaUrl ?? '').slice(0,500);
  ad.mediaType = String(req.body.mediaType ?? ad.mediaType ?? 'image');
  ad.linkUrl = String(req.body.linkUrl ?? ad.linkUrl ?? '').slice(0,500);
  ad.buttonText = String(req.body.buttonText ?? ad.buttonText ?? 'Open').slice(0,40);
  ad.frequencyCount = Math.max(1, Math.min(50, parseInt(req.body.frequencyCount ?? ad.frequencyCount ?? '1', 10)));
  ad.frequencyPeriod = String(req.body.frequencyPeriod ?? ad.frequencyPeriod ?? 'day');
  ad.trigger = String(req.body.trigger ?? ad.trigger ?? 'any');
  ad.expiresAt = String(req.body.expiresAt ?? ad.expiresAt ?? '');
  ad.updatedAt = new Date().toISOString();
  writeJson(APP_ADS_FILE, list);
  res.json({ ok: true, ad });
});
app.post('/api/admin/app-ad/:id/toggle', (req, res) => {
  const list = readJson(APP_ADS_FILE, []);
  const ad = list.find(a => a.id === req.params.id);
  if (!ad) return res.status(404).json({ ok: false, error: 'Ad not found' });
  ad.enabled = !(ad.enabled !== false);
  ad.updatedAt = new Date().toISOString();
  writeJson(APP_ADS_FILE, list);
  res.json({ ok: true, ad });
});
app.delete('/api/admin/app-ad/:id', (req, res) => {
  const list = readJson(APP_ADS_FILE, []);
  const next = list.filter(a => a.id !== req.params.id);
  writeJson(APP_ADS_FILE, next);
  res.json({ ok: true, deleted: list.length - next.length });
});


// Manage app push notifications
app.get('/api/admin/app-notifications', (req, res) => {
  res.json({ ok: true, notifications: readJson(APP_NOTIFICATIONS_FILE, []) });
});
app.put('/api/admin/app-notification/:id', (req, res) => {
  const list = readJson(APP_NOTIFICATIONS_FILE, []);
  const n = list.find(x => x.id === req.params.id);
  if (!n) return res.status(404).json({ ok: false, error: 'Notification not found' });
  n.title = String(req.body.title ?? n.title ?? `${BRAND_NAME} notice`).slice(0,80);
  n.message = String(req.body.message ?? n.message ?? '').slice(0,500);
  n.expiresAt = String(req.body.expiresAt ?? n.expiresAt ?? '');
  n.enabled = req.body.enabled === undefined ? (n.enabled !== false) : !!req.body.enabled;
  n.updatedAt = new Date().toISOString();
  writeJson(APP_NOTIFICATIONS_FILE, list);
  res.json({ ok: true, notification: n });
});
app.post('/api/admin/app-notification/:id/toggle', (req, res) => {
  const list = readJson(APP_NOTIFICATIONS_FILE, []);
  const n = list.find(x => x.id === req.params.id);
  if (!n) return res.status(404).json({ ok: false, error: 'Notification not found' });
  n.enabled = !(n.enabled !== false);
  n.updatedAt = new Date().toISOString();
  writeJson(APP_NOTIFICATIONS_FILE, list);
  res.json({ ok: true, notification: n });
});
app.delete('/api/admin/app-notification/:id', (req, res) => {
  const list = readJson(APP_NOTIFICATIONS_FILE, []);
  const next = list.filter(x => x.id !== req.params.id);
  writeJson(APP_NOTIFICATIONS_FILE, next);
  res.json({ ok: true, deleted: list.length - next.length });
});


// ==================== MULTI-SERVER (M.M.S.) ====================
// The "local" server is this machine. Extra servers are controlled over
// SSH (key auth) by piping commands into /usr/local/bin/udp-agent on the remote box.
const SERVER_REGISTRY_FILE = path.join(__dirname, 'udp-servers.json');

function readServerRegistry() {
  try {
    const data = readJson(SERVER_REGISTRY_FILE, { servers: [] });
    const servers = Array.isArray(data.servers) ? data.servers : [];
    // both UDP servers are remote from this host — no local tunnel here
    return servers;
  } catch (e) {
    // fresh install: no servers linked yet (link one from the Servers & Deployment section)
    return [];
  }
}

function readRegistryRaw() {
  const data = readJson(SERVER_REGISTRY_FILE, { servers: [], pending: [] });
  if (!Array.isArray(data.servers)) data.servers = [];
  if (!Array.isArray(data.pending)) data.pending = [];
  return data;
}

function writeRegistryRaw(data) { writeJson(SERVER_REGISTRY_FILE, data); }

function nextServerId(servers) {
  let max = 1;
  for (const s of servers) {
    const m = /^s(\d+)$/.exec(String(s.id || ''));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return 's' + (max + 1);
}

function getTargetServer(id) {
  const reg = readServerRegistry();
  if (!id) return reg.find(s => s.local) || reg[0];
  return reg.find(s => s.id === id) || null;
}

function loadSsh() {
  return import('ssh2').then(m => (m && m.Client) ? m : (m.default || m));
}

function escapeRemoteArg(v) {
  const s = String(v == null ? '' : v);
  return `'` + s.replace(/'/g, `'\\''`) + `'`;
}

// Run '/usr/local/bin/udp-agent <args>' either locally or on a remote server.
// Returns { out, err, code }.
function runOnServer(server, args) {
  const cmdline = ['/usr/local/bin/udp-agent'].concat(args.map(escapeRemoteArg)).join(' ');
  if (server.local) {
    return new Promise(resolve => {
      exec(cmdline, { timeout: 30000 }, (error, stdout, stderr) => {
        resolve({ out: String(stdout || ''), err: String(stderr || ''), code: error ? (error.code || 1) : 0 });
      });
    });
  }
  return loadSsh().then(sshMod => new Promise((resolve, reject) => {
    const conn = new sshMod.Client();
    let settled = false;
    const done = v => { if (!settled) { settled = true; try { conn.end(); } catch (e) {} resolve(v); } };
    const fail = e => { if (!settled) { settled = true; try { conn.end(); } catch (x) {} reject(e); } };
    conn.on('ready', () => {
      conn.exec(cmdline, (err, stream) => {
        if (err) return fail(err);
        let out = '', errOut = '';
        stream.on('data', d => { out += d; });
        stream.stderr.on('data', d => { errOut += d; });
        stream.on('close', code => done({ out, err: errOut, code: code == null ? 0 : code }));
      });
    });
    conn.on('error', fail);
    const opts = {
      host: server.host,
      port: server.port || 22,
      username: server.username || 'root',
      readyTimeout: 7000
    };
    if (server.password) opts.password = server.password;
    if (server.keyFile) {
      try { opts.privateKey = fs.readFileSync(server.keyFile); } catch (e) { return fail(e); }
    }
    try { conn.connect(opts); } catch (e) { fail(e); }
  }));
}

// Turns agent output into a proper JSON HTTP response.
function relayToServer(res, result) {
  const text = String(result.out || '').trim();
  const errors = String(result.err || '').trim();
  if (result.code !== 0 || text.startsWith('ERR')) {
    return res.status(502).json({ error: text || errors || 'Server agent failed' });
  }
  if (text.startsWith('USER|') || text.startsWith('{')) {
    try { return res.json(JSON.parse(text)); } catch (e) {}
  }
  return res.json({ success: true, output: text, stderr: errors });
}

function relayError(res, err) {
  console.error('Multi-server error:', err && err.message || err);
  return res.status(502).json({ error: 'Server communication failed: ' + (err && err.message || 'unknown error') });
}
// ==================== END MULTI-SERVER ====================

// ==================== USAGE (per-client bytes from udp-usage) ====================
// ==================== DEVICE LIMITER (udp-connlimit) ====================
// Live per-client device counts + recent enforcement events.
// ===== Server bootstrap ("Link a new server") =====
// Everything below is served under /api/ so a brand-new box can reach it without a
// portal login. Enrollment itself is authorised by a single-use, 24 h link token.
const SETUP_DIR = path.join(__dirname, 'setup');
const PORTAL_PUBKEY_FILE = path.join(__dirname, 'keys/udp_portal_key.pub');
const LINK_TTL_MS = 24 * 60 * 60 * 1000;

// Where this portal is reachable from outside (config override, else the request itself).
function publicBase(req) {
  const configured = String(cfg('public_url', 'PORTAL_PUBLIC_URL', ''));
  if (configured) return configured.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}`;
}

function sendSetupFile(res, file, name, type) {
  if (!fs.existsSync(file)) return res.status(404).json({ ok: false, error: `missing on the portal: ${name}` });
  res.setHeader('Content-Type', type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(file).pipe(res);
}

app.get('/api/setup/install.sh', (req, res) =>
  sendSetupFile(res, path.join(SETUP_DIR, 'install.sh'), 'install.sh', 'text/plain; charset=utf-8'));

app.get('/api/setup/bundle.tar.gz', (req, res) =>
  sendSetupFile(res, path.join(SETUP_DIR, 'bundle.tar.gz'), 'bundle.tar.gz'));

app.get('/api/setup/source.tar.gz', (req, res) =>
  sendSetupFile(res, path.join(SETUP_DIR, 'source.tar.gz'), 'udp-server-bootstrap.tar.gz'));

app.get('/api/setup/udp-custom', (req, res) =>
  sendSetupFile(res, path.join(SETUP_DIR, 'udp-custom'), 'udp-custom'));

app.get('/api/setup/portal_key.pub', (req, res) =>
  sendSetupFile(res, PORTAL_PUBKEY_FILE, 'portal_key.pub', 'text/plain; charset=utf-8'));

// Create a single-use enrollment token and hand back the one-liner to run on the new box.
app.post('/api/servers/link', (req, res) => {
  const reg = readRegistryRaw();
  const name = String((req.body && req.body.name) || '').trim() || 'New UDP server';
  const token = crypto.randomBytes(18).toString('hex');
  const entry = { token, name, created_at: Date.now(), expires_at: Date.now() + LINK_TTL_MS, created_by: 'admin' };
  // keep only live tokens
  reg.pending = (reg.pending || []).filter(p => p.expires_at > Date.now());
  reg.pending.push(entry);
  writeRegistryRaw(reg);
  const portal = (req.body && req.body.portal) || publicBase(req);
  const command = `curl -fsSL '${portal}/api/setup/install.sh' | PORTAL_URL='${portal}' ENROLL_TOKEN='${token}' SERVER_NAME='${name.replace(/'/g, "")}' bash`;
  res.json({ ok: true, token, name, expires_at: entry.expires_at, command, portal });
});

// Called by the new server itself (no session - the token is the credential).
app.post('/api/servers/enroll', (req, res) => {
  const body = req.body || {};
  const token = String(body.token || '').trim();
  const reg = readRegistryRaw();
  const pending = (reg.pending || []).find(p => p.token === token);
  if (!pending) return res.status(403).json({ ok: false, error: 'invalid or already used link token' });
  if (pending.expires_at && Date.now() > pending.expires_at) {
    reg.pending = reg.pending.filter(p => p.token !== token);
    writeRegistryRaw(reg);
    return res.status(410).json({ ok: false, error: 'link token expired - generate a new one in the portal' });
  }
  const host = String(body.host || '').trim();
  if (!/^[0-9a-fA-F.:]+$/.test(host)) return res.status(400).json({ ok: false, error: 'bad host' });

  let existing = reg.servers.find(s => s.host === host);
  const id = existing ? existing.id : nextServerId(reg.servers);
  const entry = {
    id,
    name: String(body.name || pending.name || `UDP Server ${host}`).slice(0, 80),
    host,
    port: Number(body.ssh_port) || 22,
    udpPort: Number(body.udp_port) || 36712,
    username: 'root',
    keyFile: path.join(__dirname, 'keys/udp_portal_key'),
    local: false,
    enabled: true,
    enrolled_at: Date.now(),
    agent_version: String(body.version || ''),
    hostname: String(body.hostname || '')
  };
  if (existing) Object.assign(existing, entry); else reg.servers.push(entry);
  reg.pending = reg.pending.filter(p => p.token !== token);
  writeRegistryRaw(reg);
  console.log(`[servers] enrolled ${id} ${entry.host} (${entry.name})`);
  res.json({ ok: true, id, name: entry.name, portal: publicBase(req) });
});

// Cancel every unused install command.
app.delete('/api/servers/pending', (req, res) => {
  const reg = readRegistryRaw();
  const n = (reg.pending || []).length;
  reg.pending = [];
  writeRegistryRaw(reg);
  res.json({ ok: true, cleared: n });
});

app.delete('/api/servers/:id', (req, res) => {
  const reg = readRegistryRaw();
  const id = String(req.params.id);
  const before = reg.servers.length;
  reg.servers = reg.servers.filter(s => s.id !== id);
  if (reg.servers.length === before) return res.status(404).json({ ok: false, error: 'no such server' });
  writeRegistryRaw(reg);
  res.json({ ok: true });
});

app.get('/api/devices', async (req, res) => {
  try {
    const reg = readServerRegistry();
    const srv = req.query.server ? reg.find(s => s.id === req.query.server) : null;
    if (!srv) return res.status(400).json({ error: 'unknown server', clients: [], events: [] });
    if (srv.enabled === false) return res.json({ server: srv.id, clients: [], events: [], error: 'disabled' });
    const r = await runOnServerRaw(srv, '/usr/local/bin/udp-connlimit status --json 2>/dev/null || echo "{}"');
    let d = {};
    try { d = JSON.parse(String(r.out || '{}') || '{}'); } catch (e) { d = {}; }
    return res.json(Object.assign({ server: srv.id, clients: [], events: [] }, d));
  } catch (e) {
    return res.status(502).json({ error: String((e && e.message) || e), clients: [], events: [] });
  }
});

// Change how many devices one account may use at the same time (0 = unlimited).
app.post('/api/users/set-limit', async (req, res) => {
  try {
    const body = req.body || {};
    const username = String(body.username || '').trim();
    const limit = String(body.limit == null ? '' : body.limit).trim();
    const serverId = String(body.server || 'local').trim();
    if (!username) return res.status(400).json({ error: 'username is required' });
    if (!/^\d+$/.test(limit)) return res.status(400).json({ error: 'limit must be a whole number (0 = unlimited)' });
    const srv = getTargetServer(serverId);
    if (!srv) return res.status(400).json({ error: 'Unknown server selected' });
    const r = await runOnServer(srv, ['set-limit', username, limit]);
    if (r.code !== 0) return relayToServer(res, r);
    return res.json({ ok: true, username, limit: Number(limit),
      message: Number(limit) === 0 ? `${username} can now use unlimited devices` : `${username} is now limited to ${limit} device(s)` });
  } catch (e) {
    return relayError(res, e);
  }
});
// ==================== END DEVICE LIMITER ====================

app.get('/api/usage', async (req, res) => {
  try {
    const reg = readServerRegistry();
    const srv = req.query.server ? reg.find(s => s.id === req.query.server) : reg[0];
    if (!srv) return res.status(400).json({ error: 'unknown server' });
    if (srv.enabled === false) return res.json({ server: srv.id, clients: [], error: 'disabled' });
    const cmd = 'UDP_UNIT=udp-custom /usr/local/bin/udp-usage report --json 2>/dev/null || true';
    const r = await runOnServerRaw(srv, cmd);
    let data = {};
    try { data = JSON.parse(String(r.out || '{}')); } catch (e) { data = {}; }
    res.json({ server: srv.id, date: data.date || null, clients: Array.isArray(data.clients) ? data.clients : [] });
  } catch (e) {
    res.status(502).json({ error: String((e && e.message) || e), clients: [] });
  }
});

// Catch all route to serve index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'frontend/index.html'));
});

const PORT = Number(process.env.PORT) || Number(cfg('port', 'PORT', 3000)) || 3000;
try { fs.mkdirSync(path.join(__dirname, 'expiration'), { recursive: true }); } catch (e) {}
app.listen(PORT, () => {
  console.log(`✅ UDP Web Portal running on Port ${PORT}`);
  
  // 🔥 INSTANT EMAIL CONFIRMATION ON DEPLOYMENT!
  console.log('📧 Dispatching instant deployment success confirmation report...');
  sendExpiryReport(true).catch((err) => {
    console.error('Failed to dispatch instant deployment email:', err.message);
  });
});
