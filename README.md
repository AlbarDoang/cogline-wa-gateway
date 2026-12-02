# Cogline WA Gateway

Self-hosted multi-project WhatsApp OTP & Notification Gateway built with Node.js, Express, and `@whiskeysockets/baileys`.

## Features
- **Multi-Project, Single or Multi-Number:** Share 1 WhatsApp number across Hub Auth API, CUKON, TROLIA, and Koperasi GAS — or create separate sessions anytime.
- **Admin Web Dashboard:** Scan QR Code, real-time connection status, 1-click *Ganti Nomor (Logout)*, Test Send OTP form, and live delivery logs.
- **Anti-Ban Sequential Queue:** Rate-limited per-session queue (`SEND_DELAY_MS`) + automatic exponential reconnect.
- **Drop-in REST API:** `POST /api/send` protected by `X-API-Key`.

## Quick Start
```bash
npm install
cp .env.example .env
npm start
```
Open `http://localhost:3100` in your browser to scan the QR Code.

## Production Deployment (VPS / PM2)
```bash
npm install -g pm2
pm2 start src/server.js --name cogline-wa-gateway
pm2 save
```
