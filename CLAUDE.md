# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install       # install deps (requires Node 20.x, and Google Chrome for the Puppeteer/whatsapp-web.js path)
npm start          # run the server (node server.js) — no dev/watch script defined
```

There is no build step, linter, or test suite configured in this repo. `npm run dev` mentioned in README does not exist as a script — use `npm start` (or `node server.js` directly, `nodemon` if you want auto-reload).

Local `.env` requires at minimum `MONGO_URI` and `PORT`. `WEBHOOK_VERIFY_TOKEN` is optional (defaults to `mi_token_secreto`) and used for the Meta webhook GET verification handshake.

Production runs via PM2 (process `wa-multisession`, folder `~/wa-multi-session-backend` on droplet `notificaciones-wa`) behind nginx → `localhost:3000` (see [DEPLOYMENT.md](DEPLOYMENT.md) for the update/restart/verify commands). Deploying is manual (`git pull` + `pm2 restart`); pushing to `main` does not deploy. Only run `npm install` when `package.json`/lockfile changed, and never interrupt it — a half-installed `node_modules` leaves the process `online` but not listening (`ERR_MODULE_NOT_FOUND`, API returns 502).

## Architecture

This is a single Express + Socket.IO app (`server.js`) that bridges **two entirely separate WhatsApp integrations**. They don't share code paths — know which one an endpoint belongs to before touching it:

1. **whatsapp-web.js (unofficial, browser-automation) path** — [sessions/sessionManager.js](sessions/sessionManager.js)
   - Drives a real WhatsApp Web session per `clientId` via Puppeteer/Chrome, authenticated by scanning a QR code.
   - Session credentials persist to MongoDB via `RemoteAuth` + `wwebjs-mongo`'s `MongoStore` (uses a `mongoose` connection), so sessions survive restarts.
   - Active clients live in the in-memory `clients` map (`sessions/sessionManager.js`). QR codes and connection status are pushed to the frontend over Socket.IO rooms keyed by `clientId` (`socket.join(clientId)`, events: `qr`, `status`, `session_cleaned`).
   - Endpoints: `POST /api/session` (create/reuse a session), `POST /api/send` (text or image via `MessageMedia`), `POST /api/logout`, `GET /api/sessions`.

2. **WhatsApp Cloud API (official Meta Graph API) path** — [services/whatsappApi.js](services/whatsappApi.js)
   - Talks directly to `graph.facebook.com` with a per-account `phoneNumberId` + `accessToken`, used for sending pre-approved message *templates* (meeting requests/confirmations/cancellations/rejections, welcome messages, projection/result notifications).
   - A single account is configured from `.env` (`WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`); the `accountId` callers send in request bodies is ignored.
   - Generic sends: `POST /api/send-template` (body params + one optional dynamic URL button, open like the other `/api/send-*` endpoints).
   - Session messages (only inside the 24 h window after the user's last message; used by GenCampus bots): `POST /api/send-text` and `POST /api/send-interactive` (`{ to, body, header?, footer?, buttons?: [{id,title}] (max 3) | list?: {button, sections:[{title?, rows:[{id,title,description?}]}]} (max 10 rows) }`, texts clipped to Meta's limits).
   - **Inbound forwarding to GenCampus** ([services/inboundForwarder.js](services/inboundForwarder.js), `INBOUND_TEXT_FORWARD_URL` + `INBOUND_TEXT_FORWARD_SECRET`): text messages, interactive replies (`button_reply`/`list_reply`) and template quick replies whose payload is **not** JSON are POSTed as `{ from, text, replyId?, wamid, timestamp }`. Quick replies with JSON payloads stay on the Firebase path (surveys/campaigns). Every Meta delivery status is also POSTed (fire-and-forget) as `{ wamid, status, timestamp, recipientId, errors? }` to `INBOUND_STATUS_FORWARD_URL` (GenCampus `/engagement/whatsapp/status`, same secret header) when that variable is set; GenCampus matches it by wamid to its reminders/invites and ignores the rest. `/api/send-template`, `/api/send-text` and `/api/send-interactive` return `messageId` (the wamid) for that matching.
   - **Campaigns** (meetings-app bulk sends, called only from its Cloud Functions, require header `x-api-key` = `CAMPAIGN_API_KEY`; endpoints return 503 if it is unset): `GET /api/templates` lists approved templates with components (`?status=all` for every status, includes `rejected_reason`; needs `WHATSAPP_WABA_ID`), `POST /api/templates` creates a template and submits it to Meta review (`{ name, language, category, components }` in Meta's format, used by GenCampus Gen.ON), `GET /api/message-analytics?start&end` (unix seconds) returns the WABA `analytics` field for the main number at HALF_HOUR granularity (sent/delivered; queried in 15-day chunks because long half-hour ranges return Meta 500s; start clamped to the last 365 days), `GET /api/template-analytics?start&end[&templateIds]` returns Meta Template Analytics — DAILY sent/delivered/read per template, batches of 10 ids, start clamped to the last 90 days, requires Template Insights enabled on the WABA (else subcode 4182004) — both used by meetings-app's `getWaMessageAnalytics`/`getWaTemplateAnalytics`, `POST /api/campaign/send` sends `{ to, templateName, languageCode, components }` with Meta components pre-built by the caller and propagates Meta's HTTP status (429/5xx = retryable).
   - **Calendar invites** ([services/calendarInvite.js](services/calendarInvite.js)): `POST /api/email/meeting-invite` (header `x-api-key` = `CAMPAIGN_API_KEY`, called only from meetings-app's `onMeetingCalendarInvite` Cloud Function) emails an iCalendar event (`METHOD:PUBLISH` — no ATTENDEE, so Gmail shows an "Add to calendar" card instead of Yes/No/Maybe; this is what meetings-app sends — or `REQUEST`/`CANCEL`, stable `uid` + `sequence` so calendars update/remove the same event; 15-min alarm) built with nodemailer's `icalEvent`. This is the only path that sends email from this server itself (the email fallback still goes through apigencampus): `MAIL_FROM` (+ `MAIL_FROM_NAME`) with either SMTP (`SMTP_HOST`/`PORT`/`SECURE`/`USER`/`PASS`, takes precedence) or AWS SES v2 API (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_REGION`); returns 503 when unconfigured. Transport is created lazily on first send.
   - **Groups**: `POST /api/groups` (`{ subject, description?, joinApprovalMode?: 'auto_approve' | 'approval_required' }`, open like the `/api/send-*` endpoints) creates a WhatsApp group from the business number via Meta's Groups API.
   - Sending template messages with dynamic image headers requires uploading the image to Meta first via `uploadMedia()` to get a `media.id`, then referencing that id in the template's header component.
   - Inbound messages/status callbacks from Meta land on `GET/POST /webhook` in `server.js` (GET does the `hub.verify_token` handshake; POST dispatches text messages to `services/webhookHandler.js` and failed-delivery statuses to the email fallback system).

### Quick-reply button replies ([services/surveyHandler.js](services/surveyHandler.js))

`message.type === 'button'` webhook events go to `processButtonReply`, which parses the button payload JSON and forwards it to the meetings-app Cloud Function at `FIREBASE_WA_REPLY_FN_URL` (falls back to `FIREBASE_SURVEY_FN_URL`) with header `x-webhook-secret` = `FIREBASE_SURVEY_SECRET`. Two payload formats: campaigns `{t:"wac", e:eventId, c:campaignId, u:userId, b:buttonIndex}` and the legacy "valor de negocio" survey `{t:"encuesta_valor_negocio", v, e}`. Env vars are read lazily (at call time) because `server.js` runs `dotenv.config()` after imports are evaluated.

Inbound **text** messages containing a digit are first offered to the same function as `{ type: "text", phone, text, wamid, timestamp }` (`offerTextToMeetings`): meetings-app answers `{ handled, reply? }` — `handled: true` means it was a chat reply to its company survey ("5 20000"), so the server sends `reply` with `sendTextMessage` and does **not** forward it to GenCampus or the confirmation handler; on `handled: false` or any error the text continues to GenCampus as before.

The same function also receives every Meta delivery status (`forwardMessageStatus`, fire-and-forget from the `/webhook` statuses loop) as `{ type: "status", wamid, status, timestamp, recipientId, errors? }`; meetings-app uses it to track sent/delivered/read/failed of the messages it logged in `events/{eventId}/waMessages` and ignores the rest.

### Email fallback system ([services/emailFallback.js](services/emailFallback.js))

Only applies to the **Cloud API** path (`/api/send-*` template endpoints), not the whatsapp-web.js path. Callers can optionally pass `fallbackEmail`/`fallbackSubject`/`fallbackHtml` (+ optional `fallbackFromName`/`fallbackFromEmail`/`fallbackCc`/`fallbackBcc`) in the request body:
- On a **synchronous** send failure (the Graph API call itself throws), `tryEmailFallback()` fires immediately.
- On a **successful** send, `registerFallbackForMessage(msgId, reqBody)` stashes the fallback payload in an in-memory `Map` keyed by Meta's message id (auto-expires after 24h). If Meta's webhook later reports that message as `status: 'failed'`, `triggerFallbackFromWebhook()` looks it up and sends the email then.
- Emails are actually sent by POSTing to an external service at `apigencampus.geniality.com.co/email/custom` (not part of this repo).

### Meeting templates `_v2` with automatic fallback

`/api/send-meeting-request` and `/api/send-meeting-confirmation` try a newer Meta template first and fall back to the original one when Meta rejects it as unavailable (`sendWithV2Fallback` / `isTemplateUnavailable` in `server.js`: error codes 132000/132001/132005/132007/132012/132015/132016 — not approved, missing, parameter mismatch, paused, disabled). Any other error still propagates to the email fallback. The response includes `template: "v2" | "v1"`.
- `solicitud_reunion_v2` is used when the body has `platformUrl` (meetings-app access link): body `{{1}}` evento, `{{2}}` nombre, `{{3}}` empresa, `{{4}}` correo, `{{5}}` teléfono, `{{6}}` mensaje, `{{7}}` link (no cargo); same Aceptar/Rechazar URL buttons.
- `confirmacion_reunion_v2` is used when the body has `agendaUrl` (suffix only, for button `https://gen-meetings.netlify.app/{{1}}`): body `{{1}}` evento, `{{2}}` aceptó, `{{3}}` con quién, `{{4}}` empresa, `{{5}}` `counterpartPhone`, `{{6}}` `counterpartEmail`, `{{7}}` horario, `{{8}}` mesa; URL button "Ver mi agenda".

### Data layer

Two independent Mongo connections exist side by side — don't assume they're unified:
- [db/mongo.js](db/mongo.js) opens a raw `MongoClient` and is only used once at startup in `server.js` to confirm connectivity/log; nothing else queries through it.
- `mongoose` (connected lazily in `sessions/sessionManager.js` on first session creation, using the same `MONGO_URI`) backs both the `wwebjs-mongo` `MongoStore` (session auth blobs) and the `Confirmation` model ([models/Confirmation.js](models/Confirmation.js)), which `services/webhookHandler.js` uses to match an inbound "sí/no" WhatsApp reply to the most recent pending confirmation for that phone number.

### Conventions worth knowing

- All phone numbers passed to Cloud API endpoints are normalized with `String(to).replace(/[^0-9]/g, '').replace(/^0+/, '')` and validated to be 10–15 digits before sending.
- Route handlers in `server.js` are long and largely follow one pattern per Cloud API template endpoint: validate required body fields → look up `accountId` via `getAccount()` → clean phone → build the Meta `template` payload (body/header/button components) → `sendTemplateWithButtons()` or `sendTemplateWithParams()` → on success `registerFallbackForMessage()`, on failure `tryEmailFallback()`.
- ES modules throughout (`"type": "module"` in package.json) — use `import`/`export`, not `require`.
