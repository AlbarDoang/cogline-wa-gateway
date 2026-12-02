const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const AUTH_ROOT = path.join(__dirname, '..', 'auth_info');
const DATA_ROOT = path.join(__dirname, '..', 'data');
const SESSIONS_FILE = path.join(DATA_ROOT, 'sessions.json');
const LOGS_FILE = path.join(DATA_ROOT, 'logs.json');
const SEND_DELAY_MS = Math.max(400, Number(process.env.SEND_DELAY_MS || 1200));
const DEFAULT_SESSION = (process.env.DEFAULT_SESSION || 'main').trim() || 'main';

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

function ensureDirs() {
  if (!fs.existsSync(AUTH_ROOT)) fs.mkdirSync(AUTH_ROOT, { recursive: true });
  if (!fs.existsSync(DATA_ROOT)) fs.mkdirSync(DATA_ROOT, { recursive: true });
}

function normalizePhoneToJid(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) {
    throw new Error('Nomor tujuan tidak valid atau kosong.');
  }
  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1);
  } else if (digits.startsWith('8')) {
    digits = '62' + digits;
  }
  if (digits.length < 9 || digits.length > 16) {
    throw new Error('Panjang nomor WhatsApp tidak valid.');
  }
  return {
    normalizedPhone: digits,
    jid: `${digits}@s.whatsapp.net`,
  };
}

class WhatsAppManager {
  constructor() {
    ensureDirs();
    this.sessions = new Map();
    this.logs = this._readLogs();
  }

  _readSavedSessionIds() {
    try {
      if (fs.existsSync(SESSIONS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
        if (Array.isArray(parsed) && parsed.length > 0) {
          return [...new Set(parsed.map((s) => String(s).trim()).filter(Boolean))];
        }
      }
    } catch (_) {}
    return [DEFAULT_SESSION];
  }

  _persistSessionIds() {
    try {
      const ids = Array.from(this.sessions.keys());
      fs.writeFileSync(SESSIONS_FILE, JSON.stringify(ids, null, 2));
    } catch (_) {}
  }

  _readLogs() {
    try {
      if (fs.existsSync(LOGS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(LOGS_FILE, 'utf8'));
        if (Array.isArray(parsed)) return parsed.slice(0, 150);
      }
    } catch (_) {}
    return [];
  }

  _appendLog(entry) {
    this.logs.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (this.logs.length > 150) {
      this.logs = this.logs.slice(0, 150);
    }
    try {
      fs.writeFileSync(LOGS_FILE, JSON.stringify(this.logs, null, 2));
    } catch (_) {}
  }

  async initAll() {
    const ids = this._readSavedSessionIds();
    for (const id of ids) {
      await this.startSession(id);
    }
  }

  async startSession(sessionId) {
    const cleanId = String(sessionId || DEFAULT_SESSION)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '');
    if (!cleanId) throw new Error('Nama sesi tidak valid.');

    const existing = this.sessions.get(cleanId);
    if (existing && existing.socket && (existing.status === 'connected' || existing.status === 'connecting')) {
      return this.getSessionInfo(cleanId);
    }

    const sessionState = existing || {
      id: cleanId,
      socket: null,
      status: 'connecting',
      qrDataUrl: null,
      phoneNumber: null,
      pushName: null,
      lastConnectedAt: null,
      lastError: null,
      queue: Promise.resolve(),
      reconnectAttempts: 0,
      reconnectTimer: null,
    };

    if (sessionState.reconnectTimer) {
      clearTimeout(sessionState.reconnectTimer);
      sessionState.reconnectTimer = null;
    }

    sessionState.status = 'connecting';
    sessionState.lastError = null;
    this.sessions.set(cleanId, sessionState);
    this._persistSessionIds();

    const authDir = path.join(AUTH_ROOT, cleanId);
    if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ['Cogline WA Gateway', 'Chrome', '1.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    sessionState.socket = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          sessionState.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          sessionState.status = 'qr';
        } catch (err) {
          sessionState.lastError = err.message;
        }
      }

      if (connection === 'open') {
        sessionState.status = 'connected';
        sessionState.qrDataUrl = null;
        sessionState.reconnectAttempts = 0;
        sessionState.lastConnectedAt = new Date().toISOString();
        sessionState.lastError = null;
        const rawUser = sock.user || {};
        sessionState.phoneNumber = rawUser.id ? String(rawUser.id).split(':')[0].split('@')[0] : null;
        sessionState.pushName = rawUser.name || rawUser.verifiedName || null;
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        sessionState.socket = null;
        sessionState.qrDataUrl = null;

        if (isLoggedOut) {
          sessionState.status = 'logged_out';
          sessionState.phoneNumber = null;
          sessionState.pushName = null;
          // Hapus kredensial lama agar otomatis siap scan QR nomor baru
          try {
            fs.rmSync(authDir, { recursive: true, force: true });
          } catch (_) {}
          sessionState.reconnectTimer = setTimeout(() => {
            this.startSession(cleanId).catch(() => {});
          }, 1500);
        } else {
          sessionState.status = 'disconnected';
          sessionState.lastError = lastDisconnect?.error?.message || 'Koneksi terputus, menyambung ulang...';
          sessionState.reconnectAttempts += 1;
          const backoffMs = Math.min(30000, 2000 * sessionState.reconnectAttempts);
          sessionState.reconnectTimer = setTimeout(() => {
            this.startSession(cleanId).catch(() => {});
          }, backoffMs);
        }
      }
    });

    return this.getSessionInfo(cleanId);
  }

  async logoutAndResetSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Sesi '${sessionId}' tidak ditemukan.`);

    if (s.reconnectTimer) {
      clearTimeout(s.reconnectTimer);
      s.reconnectTimer = null;
    }

    try {
      if (s.socket) {
        await s.socket.logout().catch(() => {});
        s.socket.end?.();
      }
    } catch (_) {}

    s.socket = null;
    s.qrDataUrl = null;
    s.phoneNumber = null;
    s.pushName = null;
    s.status = 'connecting';

    const authDir = path.join(AUTH_ROOT, sessionId);
    try {
      fs.rmSync(authDir, { recursive: true, force: true });
    } catch (_) {}

    await this.startSession(sessionId);
    return this.getSessionInfo(sessionId);
  }

  async deleteSession(sessionId) {
    if (sessionId === DEFAULT_SESSION) {
      throw new Error('Sesi utama tidak dapat dihapus. Gunakan fitur Ganti Nomor / Logout.');
    }
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Sesi '${sessionId}' tidak ditemukan.`);

    if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
    try {
      if (s.socket) {
        await s.socket.logout().catch(() => {});
        s.socket.end?.();
      }
    } catch (_) {}

    this.sessions.delete(sessionId);
    this._persistSessionIds();

    const authDir = path.join(AUTH_ROOT, sessionId);
    try {
      fs.rmSync(authDir, { recursive: true, force: true });
    } catch (_) {}
  }

  getSessionInfo(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return {
      id: s.id,
      status: s.status,
      phoneNumber: s.phoneNumber,
      pushName: s.pushName,
      qrDataUrl: s.qrDataUrl,
      lastConnectedAt: s.lastConnectedAt,
      lastError: s.lastError,
      isDefault: s.id === DEFAULT_SESSION,
    };
  }

  listSessions() {
    return Array.from(this.sessions.keys()).map((id) => this.getSessionInfo(id));
  }

  getLogs() {
    return this.logs;
  }

  async sendMessage({ sessionId, target, message, project = 'General' }) {
    const chosenId = String(sessionId || DEFAULT_SESSION).trim() || DEFAULT_SESSION;
    const session = this.sessions.get(chosenId);

    if (!session) {
      throw new Error(`Sesi WhatsApp '${chosenId}' tidak ditemukan.`);
    }
    if (session.status !== 'connected' || !session.socket) {
      throw new Error(`Sesi '${chosenId}' belum terhubung ke WhatsApp (status: ${session.status}). Silakan scan QR di dashboard.`);
    }

    const cleanMessage = String(message || '').trim();
    if (!cleanMessage) {
      throw new Error('Isi pesan tidak boleh kosong.');
    }

    const { normalizedPhone, jid } = normalizePhoneToJid(target);

    // Masukkan ke antrean per-sesi agar tidak terjadi spam burst
    const resultPromise = session.queue.then(async () => {
      try {
        const [onWa] = await session.socket.onWhatsApp(jid).catch(() => [{ exists: true, jid }]);
        const finalJid = onWa?.jid || jid;

        const sent = await session.socket.sendMessage(finalJid, { text: cleanMessage });
        this._appendLog({
          sessionId: chosenId,
          project: String(project || 'General'),
          target: normalizedPhone,
          status: 'sent',
          messageId: sent?.key?.id || null,
          preview: cleanMessage.slice(0, 80),
        });

        await new Promise((r) => setTimeout(r, SEND_DELAY_MS));

        return {
          success: true,
          session: chosenId,
          target: normalizedPhone,
          messageId: sent?.key?.id || null,
        };
      } catch (err) {
        this._appendLog({
          sessionId: chosenId,
          project: String(project || 'General'),
          target: normalizedPhone,
          status: 'failed',
          error: err.message,
          preview: cleanMessage.slice(0, 80),
        });
        throw err;
      }
    });

    session.queue = resultPromise.catch(() => {});
    return resultPromise;
  }
}

module.exports = new WhatsAppManager();
