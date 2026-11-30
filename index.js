require('dotenv').config();
const {
    DisconnectReason,
    jidNormalizedUser,
    proto
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const express = require('express');
const fs = require('fs');
const path = require('path');

const { wasi_connectSession, wasi_clearSession } = require('./wasilib/session');
const { wasi_connectDatabase } = require('./wasilib/database');

const config = require('./wasi');
const { cleanTempFiles } = require('./wasilib/cleaner');

const wasi_app = express();
const wasi_port = process.env.PORT || 3000;

const QRCode = require('qrcode');

// -----------------------------------------------------------------------------
// PROCESS STABILITY HANDLERS (24/7 UPTIME PROTECTION)
// -----------------------------------------------------------------------------
process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught Exception:', err.message);
});

process.on('unhandledRejection', (reason) => {
    console.error('❌ Unhandled Rejection:', reason);
});

// -----------------------------------------------------------------------------
// SESSION STATE
// -----------------------------------------------------------------------------
const sessions = new Map();
let serverStarted = false;

// Middleware
wasi_app.use(express.json());
wasi_app.use(express.static(path.join(__dirname, 'public')));

// Keep-Alive Route
wasi_app.get('/ping', (req, res) => res.status(200).send('pong'));

// Auto Clear Memory every 30 minutes
setInterval(() => {
    try {
        cleanTempFiles(true);
    } catch (e) {
        console.error('Auto clean error:', e.message);
    }
}, 30 * 60 * 1000);

// -----------------------------------------------------------------------------
// TARGET JIDS CONFIGURATION
// -----------------------------------------------------------------------------
function getTargetJids() {
    return process.env.TARGET_JIDS
        ? process.env.TARGET_JIDS.split(',').map(id => id.trim()).filter(Boolean)
        : [];
}

// -----------------------------------------------------------------------------
// HELPER FUNCTIONS FOR UNIVERSAL FORWARDING
// -----------------------------------------------------------------------------
function unwrapMessageContent(rawMsg) {
    let current = rawMsg;
    while (
        current?.ephemeralMessage?.message ||
        current?.viewOnceMessageV2?.message ||
        current?.viewOnceMessageV2Extension?.message ||
        current?.viewOnceMessage?.message ||
        current?.documentWithCaptionMessage?.message ||
        current?.editedMessage?.message
    ) {
        current =
            current.ephemeralMessage?.message ||
            current.viewOnceMessageV2?.message ||
            current.viewOnceMessageV2Extension?.message ||
            current.viewOnceMessage?.message ||
            current.documentWithCaptionMessage?.message ||
            current.editedMessage?.message;
    }
    return current;
}

function cleanAllContextInfo(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    if (obj.contextInfo) {
        delete obj.contextInfo.forwardingScore;
        delete obj.contextInfo.isForwarded;
        delete obj.contextInfo.participant;
        delete obj.contextInfo.stanzaId;
        delete obj.contextInfo.quotedMessage;
    }
    for (const key of Object.keys(obj)) {
        if (typeof obj[key] === 'object') {
            cleanAllContextInfo(obj[key]);
        }
    }
    return obj;
}

// -----------------------------------------------------------------------------
// SESSION MANAGEMENT
// -----------------------------------------------------------------------------
async function startSession(sessionId) {
    if (sessions.has(sessionId)) {
        const existing = sessions.get(sessionId);
        if (existing.isConnected && existing.sock) {
            console.log(`Session ${sessionId} is already connected.`);
            return;
        }

        if (existing.sock) {
            try {
                existing.sock.ev.removeAllListeners('connection.update');
                existing.sock.ev.removeAllListeners('messages.upsert');
                existing.sock.end(undefined);
            } catch (_) {}
            sessions.delete(sessionId);
        }
    }

    console.log(`🚀 Starting session: ${sessionId}`);

    const sessionState = {
        sock: null,
        isConnected: false,
        qr: null,
        reconnectAttempts: 0,
    };
    sessions.set(sessionId, sessionState);

    const { wasi_sock, saveCreds } = await wasi_connectSession(false, sessionId);
    sessionState.sock = wasi_sock;

    wasi_sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            sessionState.qr = qr;
            sessionState.isConnected = false;
        }

        if (connection === 'close') {
            sessionState.isConnected = false;
            const statusCode = (lastDisconnect?.error instanceof Boom)
                ? lastDisconnect.error.output.statusCode
                : 500;

            const shouldReconnect = statusCode !== DisconnectReason.loggedOut && statusCode !== 440;

            if (shouldReconnect) {
                setTimeout(() => { startSession(sessionId); }, 3000);
            } else {
                sessions.delete(sessionId);
                await wasi_clearSession(sessionId);
            }
        } else if (connection === 'open') {
            sessionState.isConnected = true;
            sessionState.qr = null;
            console.log(`✅ ${sessionId}: Connected to WhatsApp`);
        }
    });

    wasi_sock.ev.on('creds.update', saveCreds);

    wasi_sock.ev.on('messages.upsert', async wasi_m => {
        try {
            const wasi_msg = wasi_m.messages[0];
            if (!wasi_msg || !wasi_msg.message) return;

            const rawFrom = wasi_msg.key.remoteJid;
            const msgContent = unwrapMessageContent(wasi_msg.message);

            const msgText = (
                msgContent?.conversation ||
                msgContent?.extendedTextMessage?.text ||
                msgContent?.imageMessage?.caption ||
                msgContent?.videoMessage?.caption ||
                msgContent?.documentMessage?.caption ||
                ''
            ).trim();

            // !jid COMMAND - CURRENT CHAT / GROUP JID
            if (msgText.toLowerCase() === '!jid') {
                await wasi_sock.sendMessage(
                    rawFrom,
                    { text: `📍 JID: ${rawFrom}` },
                    { quoted: wasi_msg }
                );
                return;
            }

            // !gjid COMMAND - ALL GROUPS & COMMUNITIES JID LIST
            if (msgText.toLowerCase() === '!gjid') {
                try {
                    const getGroups = await wasi_sock.groupFetchAllParticipating();
                    const groups = Object.values(getGroups);

                    if (groups.length === 0) {
                        await wasi_sock.sendMessage(
                            rawFrom,
                            { text: '❌ کوئی گروپ یا کمیونٹی نہیں ملی۔' },
                            { quoted: wasi_msg }
                        );
                        return;
                    }

                    let txt = '📌 *Groups List:*\n\n';
                    groups.forEach((g, i) => {
                        const isComm = g.isCommunity || g.isCommunityAnnounce ? 'Community' : 'Group';
                        txt += `${i + 1}. 📲 *${g.subject || 'Unnamed Group'}*\n👥 Members: ${g.participants ? g.participants.length : 'N/A'}\n🆔 : \`${g.id}\`\n📝 Type: ${isComm}\n__________________\n\n`;
                    });

                    await wasi_sock.sendMessage(rawFrom, { text: txt }, { quoted: wasi_msg });
                } catch (err) {
                    await wasi_sock.sendMessage(
                        rawFrom,
                        { text: `❌ گروپس کی لسٹ لانے میں ایرر: ${err.message}` },
                        { quoted: wasi_msg }
                    );
                }
                return;
            }

            // !forward COMMAND (FORWARDS EVERY TYPE OF MESSAGE/MEDIA)
            if (msgText.toLowerCase().startsWith('!forward')) {
                try {
                    const contextInfo = msgContent?.extendedTextMessage?.contextInfo;
                    const quotedRaw = contextInfo?.quotedMessage;

                    if (!quotedRaw) {
                        await wasi_sock.sendMessage(
                            rawFrom,
                            { text: '❌ براہِ کرم اس میسج/فائل کو ریپلائی کر کے !forward لکھیں جو آپ فارورڈ کرنا چاہتے ہیں۔' },
                            { quoted: wasi_msg }
                        );
                        return;
                    }

                    const unwrappedQuoted = unwrapMessageContent(quotedRaw);
                    const forwardContent = cleanAllContextInfo(JSON.parse(JSON.stringify(unwrappedQuoted)));

                    const args = msgText.trim().split(/\s+/);
                    let targetList = [];

                    if (args.length > 1 && args[1].includes('@')) {
                        targetList = args.slice(1).filter(id => id.includes('@')).map(id => id.trim());
                    } else {
                        targetList = getTargetJids();
                    }

                    if (targetList.length === 0) {
                        await wasi_sock.sendMessage(
                            rawFrom,
                            { text: '❌ کوئی ٹارگٹ JID کنفیگر نہیں ہے! (`TARGET_JIDS` سیٹ کریں یا `!forward target@g.us` لکھیں)' },
                            { quoted: wasi_msg }
                        );
                        return;
                    }

                    let successCount = 0;
                    for (const targetJid of targetList) {
                        for (let attempt = 1; attempt <= 2; attempt++) {
                            try {
                                await wasi_sock.relayMessage(targetJid, forwardContent, {});
                                successCount++;
                                break;
                            } catch (mediaErr) {
                                console.error(`Forward attempt ${attempt} error for ${targetJid}:`, mediaErr.message);
                                if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000));
                            }
                        }
                        await new Promise(resolve => setTimeout(resolve, 400));
                    }

                    if (successCount > 0) {
                        await wasi_sock.sendMessage(
                            rawFrom,
                            { text: `✅ کامیابی سے ${successCount} ٹارگٹ پر فارورڈ کر دیا گیا ہے!` },
                            { quoted: wasi_msg }
                        );
                    } else {
                        await wasi_sock.sendMessage(
                            rawFrom,
                            { text: '❌ فارورڈ نہیں ہو سکا۔ کنسول لاگ چیک کریں۔' },
                            { quoted: wasi_msg }
                        );
                    }
                } catch (err) {
                    console.error('Forward Command Error:', err);
                    await wasi_sock.sendMessage(
                        rawFrom,
                        { text: `❌ فارورڈ کرنے میں ناکامی: ${err.message}` },
                        { quoted: wasi_msg }
                    );
                }
            }
        } catch (e) {
            console.error('❌ General Error:', e.message);
        }
    });
}

// ============================================================
// 🚀 ALL APIS
// ============================================================

wasi_app.get('/api/status', async (req, res) => {
    const sessionId = req.query.sessionId || config.sessionId || 'wasi_session';
    const session = sessions.get(sessionId);

    let qrDataUrl = null;
    let connected = false;
    let dbConnected = !!config.mongoDbUrl;

    if (session) {
        connected = session.isConnected;
        if (session.qr) {
            try {
                qrDataUrl = await QRCode.toDataURL(session.qr, { width: 256 });
            } catch (e) { }
        }
    }

    res.json({
        sessionId,
        connected,
        qr: qrDataUrl,
        dbConnected,
        dbConfigured: !!config.mongoDbUrl,
        phoneNumber: connected ? 'Connected ✅' : '-',
        lastActive: new Date().toISOString(),
        activeSessions: Array.from(sessions.keys())
    });
});

wasi_app.post('/api/restart', async (req, res) => {
    try {
        for (const [sessionId, session] of sessions) {
            if (session.sock) { try { session.sock.end(undefined); } catch (e) {} }
        }
        sessions.clear();
        setTimeout(() => { startSession(config.sessionId || 'wasi_session').catch(err => console.error(err)); }, 1000);
        res.json({ success: true, message: 'Bot restarting...' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

wasi_app.post('/api/logout', async (req, res) => {
    try {
        const sessionId = req.query.sessionId || config.sessionId || 'wasi_session';
        const session = sessions.get(sessionId);

        if (session && session.sock) {
            try { await session.sock.logout(); } catch (e) {}
            sessions.delete(sessionId);
            await wasi_clearSession(sessionId);
        }

        res.json({ success: true, message: 'Logged out successfully' });
    } catch (error) {
        console.error('Logout error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

wasi_app.get('/api/sessions', async (req, res) => {
    const sessionList = Array.from(sessions.keys()).map(id => ({
        sessionId: id,
        isConnected: sessions.get(id)?.isConnected || false
    }));
    res.json({ success: true, sessions: sessionList, total: sessionList.length });
});

wasi_app.get('/api/health', async (req, res) => {
    res.json({
        status: 'ok',
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
        memory: process.memoryUsage(),
        sessions: sessions.size
    });
});

// -----------------------------------------------------------------------------
// SERVER START
// -----------------------------------------------------------------------------
function wasi_startServer() {
    if (serverStarted) return;
    serverStarted = true;
    wasi_app.listen(wasi_port, () => {
        console.log(`🌐 Server running on port ${wasi_port}`);
        console.log(`🤖 Commands Active: !jid, !gjid, !forward`);
    });
}

// -----------------------------------------------------------------------------
// MAIN STARTUP
// -----------------------------------------------------------------------------
async function main() {
    if (config.mongoDbUrl) {
        await wasi_connectDatabase(config.mongoDbUrl);
    }

    wasi_startServer();
    const sessionId = config.sessionId || 'wasi_session';
    await startSession(sessionId);
}

main().catch(err => console.error('Main startup error:', err));
