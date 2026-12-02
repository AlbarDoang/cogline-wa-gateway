require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const wa = require('./whatsappManager');

const app = express();
const PORT = Number(process.env.PORT || 3100);
const API_KEY = process.env.API_KEY || 'cogline-wa-secret-2026';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-cogline-2026';

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Auth middleware for API routes (supports X-API-Key, Authorization Bearer, or X-Admin-Password)
function requireAuth(req, res, next) {
  const headerApiKey = req.headers['x-api-key'];
  const authHeader = req.headers['authorization'] || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
  const adminPass = req.headers['x-admin-password'];

  if (
    (headerApiKey && headerApiKey === API_KEY) ||
    (bearerToken && (bearerToken === API_KEY || bearerToken === ADMIN_PASSWORD)) ||
    (adminPass && adminPass === ADMIN_PASSWORD)
  ) {
    return next();
  }

  return res.status(401).json({
    status: false,
    success: false,
    message: 'Unauthorized: API Key atau Password Admin tidak valid.',
  });
}

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: true,
    service: 'Cogline WA Gateway',
    uptime: Math.floor(process.uptime()),
    sessions: wa.listSessions().map((s) => ({
      id: s.id,
      status: s.status,
      phoneNumber: s.phoneNumber,
    })),
  });
});

// Admin Dashboard Auth Verify
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  if (password === ADMIN_PASSWORD || password === API_KEY) {
    return res.json({ success: true, apiKey: API_KEY });
  }
  return res.status(401).json({ success: false, message: 'Password salah.' });
});

// List all WA sessions
app.get('/api/sessions', requireAuth, (req, res) => {
  res.json({
    success: true,
    data: wa.listSessions(),
  });
});

// Create / start a new WA session
app.post('/api/sessions', requireAuth, async (req, res) => {
  try {
    const { id } = req.body || {};
    const session = await wa.startSession(id);
    res.json({ success: true, data: session });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Logout & reset session to scan a new WA number
app.post('/api/sessions/:id/logout', requireAuth, async (req, res) => {
  try {
    const session = await wa.logoutAndResetSession(req.params.id);
    res.json({
      success: true,
      message: 'Sesi diputuskan. Silakan scan QR Code dengan nomor WhatsApp baru.',
      data: session,
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Delete a custom session
app.delete('/api/sessions/:id', requireAuth, async (req, res) => {
  try {
    await wa.deleteSession(req.params.id);
    res.json({ success: true, message: 'Sesi berhasil dihapus.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Logs
app.get('/api/logs', requireAuth, (req, res) => {
  res.json({ success: true, data: wa.getLogs() });
});

// Send Message / OTP (compatible with both standard JSON and Fonnte-style target/message fields)
async function handleSend(req, res) {
  try {
    const body = req.body || {};
    const target = body.target || body.phone || body.to || body.number;
    const message = body.message || body.text || body.otp_message;
    const sessionId = body.session || body.session_id || req.headers['x-wa-session'];
    const project = body.project || req.headers['x-project-name'] || 'General';

    const result = await wa.sendMessage({ sessionId, target, message, project });

    return res.json({
      status: true,
      success: true,
      detail: 'Pesan berhasil dikirim via Cogline WA Gateway.',
      ...result,
    });
  } catch (err) {
    return res.status(422).json({
      status: false,
      success: false,
      reason: err.message,
      message: err.message,
    });
  }
}

app.post('/api/send', requireAuth, handleSend);
app.post('/api/send-message', requireAuth, handleSend);
app.post('/api/send-otp', requireAuth, handleSend);

app.listen(PORT, async () => {
  console.log(`[Cogline WA Gateway] Running at http://localhost:${PORT}`);
  await wa.initAll();
});
