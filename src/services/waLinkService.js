const fs = require("fs");
const path = require("path");
const QRCode = require("qrcode");
const pino = require("pino");
const { WaChat, WaMessage, WaContact } = require("../models/WaLink");

/**
 * Personal WhatsApp per CRM user, linked like WhatsApp Web: the user scans a
 * QR code with their phone and this server becomes one of their linked
 * devices. Uses Baileys (unofficial WhatsApp Web protocol).
 *
 * - Login keys live on disk in wa_sessions/<userId>/ (never commit that folder).
 * - Chats, contacts and messages are mirrored into MongoDB, scoped by userId.
 * - Existing chat history arrives from the phone right after linking
 *   ("history sync"); new messages arrive live while the session is open.
 *
 * Only ONE running backend may hold a given session — a second server using
 * the same wa_sessions folder kicks the first one off (connectionReplaced).
 */

// Kept OUTSIDE the backend folder: nodemon watches that folder and would
// restart the server every time WhatsApp saves its keys (breaking the login).
const SESSIONS_DIR =
  (process.env.WA_SESSIONS_DIR || "").trim() ||
  path.join(require("os").homedir(), ".gcc-crm", "wa_sessions");
const logger = pino({ level: "silent" });
const DEFAULT_CC = () => (process.env.WHATSAPP_DEFAULT_CC || "91").trim();

let baileysPromise;
const loadBaileys = () => (baileysPromise ||= import("@whiskeysockets/baileys"));

class WaLinkError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** userId → { userId, sock, state, qr, me, error, ... } */
const sessions = new Map();

const STATUS_LABEL = ["failed", "pending", "sent", "delivered", "read", "played"];
const statusLabel = (n) => STATUS_LABEL[n] || "pending";
const digits = (v) => String(v || "").replace(/\D/g, "");
const sessionDir = (userId) => path.join(SESSIONS_DIR, String(userId));
/** True once the phone has approved this device (a half-finished link doesn't count). */
function hasSavedLogin(userId) {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(sessionDir(userId), "creds.json"), "utf8"));
    return !!creds.registered;
  } catch {
    return false;
  }
}

/** "7676217251" / "+91 76762 17251" → "917676217251" */
function normalizePhone(v) {
  let d = digits(v);
  if (d.length === 10) d = DEFAULT_CC() + d;
  if (d.length < 11 || d.length > 15) throw new WaLinkError("Enter a valid mobile number");
  return d;
}

const safe = (label, fn) => async (...args) => {
  try {
    await fn(...args);
  } catch (err) {
    console.error(`[wa-link] ${label}:`, err.message);
  }
};

// --- JIDs ------------------------------------------------------------------

function isSkippedJid(B, jid) {
  return (
    !jid ||
    B.isJidBroadcast(jid) || // includes status@broadcast
    jid.endsWith("@newsletter") ||
    jid.endsWith("@call")
  );
}

/**
 * WhatsApp sometimes addresses people by a privacy id (…@lid) instead of their
 * number. Map it to the phone-number JID whenever we can, so one person = one chat.
 */
async function canonicalJid(s, jid, alt) {
  const B = await loadBaileys();
  if (!jid) return "";
  const norm = B.jidNormalizedUser(jid);
  if (!B.isLidUser(norm)) return norm;
  if (alt && B.isPnUser(alt)) {
    const pn = B.jidNormalizedUser(alt);
    await rememberLid(s, norm, pn);
    return pn;
  }
  const known = s.lidToPn.get(norm);
  if (known) return known;
  try {
    const pn = await s.sock?.signalRepository?.lidMapping?.getPNForLID(norm);
    if (pn) {
      const n = B.jidNormalizedUser(pn);
      await rememberLid(s, norm, n);
      return n;
    }
  } catch {
    /* mapping unknown — keep the lid */
  }
  return norm;
}

/** Learned lid → phone; fold any chat stored under the lid into the phone chat. */
async function rememberLid(s, lid, pn) {
  if (!lid || !pn || s.lidToPn.get(lid) === pn) return;
  s.lidToPn.set(lid, pn);
  const { userId } = s;
  const lidChat = await WaChat.findOne({ userId, jid: lid });
  if (!lidChat) return;
  try {
    await WaMessage.updateMany({ userId, chatJid: lid }, { $set: { chatJid: pn } });
  } catch {
    // same message already stored under the phone JID — drop the lid copies
    await WaMessage.deleteMany({ userId, chatJid: lid });
  }
  const pnChat = await WaChat.findOne({ userId, jid: pn });
  if (!pnChat) {
    lidChat.jid = pn;
    lidChat.lid = lid;
    lidChat.phone = pn.split("@")[0];
    await lidChat.save();
  } else {
    const newer = (lidChat.lastAt || 0) > (pnChat.lastAt || 0);
    await WaChat.updateOne(
      { _id: pnChat._id },
      {
        $set: {
          lid,
          unread: (pnChat.unread || 0) + (lidChat.unread || 0),
          name: pnChat.name || lidChat.name,
          ...(newer
            ? {
                lastText: lidChat.lastText,
                lastType: lidChat.lastType,
                lastFromMe: lidChat.lastFromMe,
                lastStatus: lidChat.lastStatus,
                lastAt: lidChat.lastAt,
              }
            : {}),
        },
      }
    );
    await WaChat.deleteOne({ _id: lidChat._id });
  }
  await WaContact.updateOne({ userId, jid: lid }, { $set: { jid: pn, lid } }).catch(() =>
    WaContact.deleteOne({ userId, jid: lid })
  );
}

// --- message parsing -------------------------------------------------------

const PREVIEW = {
  image: "📷 Photo",
  video: "🎥 Video",
  gif: "GIF",
  voice: "🎤 Voice message",
  audio: "🎵 Audio",
  document: "📄 Document",
  sticker: "Sticker",
  contact: "👤 Contact",
  location: "📍 Location",
  poll: "📊 Poll",
};

function parseContent(B, message) {
  const content = B.normalizeMessageContent(message);
  if (!content) return null;
  const type = B.getContentType(content);
  if (!type) return null;
  const c = content[type] || {};
  switch (type) {
    case "conversation":
      return { type: "text", text: content.conversation || "" };
    case "extendedTextMessage":
      return { type: "text", text: c.text || "" };
    case "imageMessage":
      return { type: "image", text: c.caption || "", media: true, mimetype: c.mimetype };
    case "videoMessage":
      return {
        type: c.gifPlayback ? "gif" : "video",
        text: c.caption || "",
        media: true,
        mimetype: c.mimetype,
      };
    case "ptvMessage":
      return { type: "video", text: "", media: true, mimetype: c.mimetype };
    case "audioMessage":
      return { type: c.ptt ? "voice" : "audio", text: "", media: true, mimetype: c.mimetype };
    case "documentMessage":
      return {
        type: "document",
        text: c.caption || "",
        media: true,
        mimetype: c.mimetype,
        fileName: c.fileName || c.title || "",
      };
    case "stickerMessage":
      return { type: "sticker", text: "", media: true, mimetype: c.mimetype || "image/webp" };
    case "contactMessage":
      return { type: "contact", text: c.displayName || "" };
    case "contactsArrayMessage":
      return { type: "contact", text: c.displayName || `${c.contacts?.length || 0} contacts` };
    case "locationMessage":
    case "liveLocationMessage":
      return {
        type: "location",
        text:
          [c.name, c.address].filter(Boolean).join(", ") ||
          (c.degreesLatitude != null ? `${c.degreesLatitude}, ${c.degreesLongitude}` : ""),
      };
    case "pollCreationMessage":
    case "pollCreationMessageV2":
    case "pollCreationMessageV3":
      return { type: "poll", text: c.name || "" };
    case "protocolMessage":
      return { protocol: c };
    case "reactionMessage":
    case "pollUpdateMessage":
    case "keepInChatMessage":
    case "pinInChatMessage":
    case "encReactionMessage":
    case "senderKeyDistributionMessage":
      return null;
    case "buttonsResponseMessage":
      return { type: "text", text: c.selectedDisplayText || "" };
    case "listResponseMessage":
      return { type: "text", text: c.title || "" };
    case "templateButtonReplyMessage":
      return { type: "text", text: c.selectedDisplayText || "" };
    default:
      return { type: type.replace(/Message$/, ""), text: "" };
  }
}

const previewOf = (type, text) => text || PREVIEW[type] || (type ? `[${type}]` : "");

function tsDate(B, ts) {
  const n = Number(B.toNumber(ts || 0));
  return n ? new Date(n * 1000) : new Date();
}

// --- persistence -----------------------------------------------------------

/**
 * Store messages (history or live). `live` = arrived in real time, so new
 * incoming ones bump the chat's unread counter.
 */
async function saveMessages(s, msgs, { live = false } = {}) {
  const B = await loadBaileys();
  const { userId } = s;
  const docs = [];
  const contactNames = new Map();

  for (const msg of msgs || []) {
    const key = msg?.key;
    if (!key?.remoteJid || !key.id || isSkippedJid(B, key.remoteJid)) continue;
    if (!msg.message) continue; // group stubs (joined/left) etc.
    const parsed = parseContent(B, msg.message);
    if (!parsed) continue;
    const chatJid = await canonicalJid(s, key.remoteJid, key.remoteJidAlt);
    if (!chatJid || isSkippedJid(B, chatJid)) continue;

    if (parsed.protocol) {
      await applyProtocol(s, chatJid, parsed.protocol);
      continue;
    }

    const isGroup = B.isJidGroup(chatJid);
    const fromMe = !!key.fromMe;
    const senderJid = fromMe
      ? ""
      : isGroup
      ? await canonicalJid(s, key.participant || "", key.participantAlt)
      : chatJid;
    if (!fromMe && msg.pushName && senderJid && !B.isJidGroup(senderJid)) {
      contactNames.set(senderJid, msg.pushName);
    }

    docs.push({
      userId,
      chatJid,
      msgId: key.id,
      fromMe,
      key: {
        remoteJid: key.remoteJid,
        id: key.id,
        fromMe,
        ...(key.participant ? { participant: key.participant } : {}),
      },
      senderJid,
      senderName: fromMe ? "" : msg.pushName || "",
      type: parsed.type,
      text: parsed.text || "",
      mimetype: parsed.mimetype || "",
      fileName: parsed.fileName || "",
      hasMedia: !!parsed.media,
      status: fromMe ? Number(msg.status ?? 2) : 0,
      timestamp: tsDate(B, msg.messageTimestamp),
      rawJson: parsed.media ? JSON.stringify(msg, B.BufferJSON.replacer) : "",
      isGroup,
    });
  }

  if (contactNames.size) {
    await WaContact.bulkWrite(
      [...contactNames].map(([jid, notify]) => ({
        updateOne: {
          filter: { userId, jid },
          update: { $set: { notify } },
          upsert: true,
        },
      })),
      { ordered: false }
    ).catch(() => {});
  }
  if (!docs.length) return [];

  const ops = docs.map(({ isGroup, status, ...d }) => ({
    updateOne: {
      filter: { userId, chatJid: d.chatJid, msgId: d.msgId },
      update: { $setOnInsert: d, $max: { status } },
      upsert: true,
    },
  }));
  const result = await WaMessage.bulkWrite(ops, { ordered: false }).catch((err) => {
    // duplicate-key races are harmless; anything else is worth a log line
    if (err.code !== 11000) console.error("[wa-link] save messages:", err.message);
    return err.result || null;
  });
  const inserted = new Set(Object.keys(result?.upsertedIds || {}).map(Number));

  // chat summaries: newest message per chat + unread bumps
  const byChat = new Map();
  docs.forEach((d, i) => {
    const e = byChat.get(d.chatJid) || { newest: d, isGroup: d.isGroup, newUnread: 0 };
    if (d.timestamp >= e.newest.timestamp) e.newest = d;
    if (live && !d.fromMe && inserted.has(i)) e.newUnread += 1;
    byChat.set(d.chatJid, e);
  });

  for (const [jid, { newest, isGroup, newUnread }] of byChat) {
    await WaChat.updateOne(
      { userId, jid },
      {
        $setOnInsert: {
          isGroup,
          phone: B.isPnUser(jid) ? jid.split("@")[0] : "",
        },
      },
      { upsert: true }
    );
    await WaChat.updateOne(
      { userId, jid, $or: [{ lastAt: null }, { lastAt: { $lte: newest.timestamp } }] },
      {
        $set: {
          lastText: previewOf(newest.type, newest.text),
          lastType: newest.type,
          lastFromMe: newest.fromMe,
          lastStatus: newest.status,
          lastAt: newest.timestamp,
        },
      }
    );
    if (newUnread) await WaChat.updateOne({ userId, jid }, { $inc: { unread: newUnread } });
    // replying from the phone reads the chat there too
    if (live && newest.fromMe) await WaChat.updateOne({ userId, jid }, { $set: { unread: 0 } });
    if (isGroup) fetchGroupName(s, jid);
  }
  return docs;
}

async function applyProtocol(s, chatJid, p) {
  const B = await loadBaileys();
  const T = B.proto.Message.ProtocolMessage.Type;
  const id = p.key?.id;
  if (!id) return;
  if (p.type === T.REVOKE) {
    await WaMessage.updateOne(
      { userId: s.userId, chatJid, msgId: id },
      { $set: { deleted: true, text: "", hasMedia: false, rawJson: "" } }
    );
  } else if (p.type === T.MESSAGE_EDIT && p.editedMessage) {
    const parsed = parseContent(B, p.editedMessage);
    if (parsed && !parsed.protocol) {
      await WaMessage.updateOne(
        { userId: s.userId, chatJid, msgId: id },
        { $set: { text: parsed.text || "", edited: true } }
      );
    }
  }
}

function fetchGroupName(s, jid) {
  if (s.groupNames.has(jid) || !s.sock) return;
  s.groupNames.add(jid);
  safe("group name", async () => {
    const chat = await WaChat.findOne({ userId: s.userId, jid }).select("name").lean();
    if (chat?.name) return;
    const meta = await s.sock.groupMetadata(jid);
    if (meta?.subject) await WaChat.updateOne({ userId: s.userId, jid }, { $set: { name: meta.subject } });
  })();
}

async function saveChats(s, chats, { fromHistory = false } = {}) {
  const B = await loadBaileys();
  const { userId } = s;
  for (const chat of chats || []) {
    const rawId = chat?.id;
    if (!rawId || isSkippedJid(B, rawId)) continue;
    const jid = await canonicalJid(s, rawId, chat.pnJid);
    if (!jid || isSkippedJid(B, jid)) continue;

    const set = {};
    const name = chat.name || chat.displayName || "";
    if (name) set.name = name;
    if (chat.archived != null) set.archived = !!chat.archived;
    if (typeof chat.unreadCount === "number") {
      if (fromHistory) set.unread = Math.max(0, chat.unreadCount);
      else if (chat.unreadCount === 0) set.unread = 0; // read on the phone
    }
    if (B.isLidUser(B.jidNormalizedUser(rawId))) set.lid = B.jidNormalizedUser(rawId);

    const ts = Number(B.toNumber(chat.conversationTimestamp || chat.lastMessageRecvTimestamp || 0));
    if (fromHistory) {
      await WaChat.updateOne(
        { userId, jid },
        {
          ...(Object.keys(set).length ? { $set: set } : {}),
          $setOnInsert: {
            isGroup: !!B.isJidGroup(jid),
            phone: B.isPnUser(jid) ? jid.split("@")[0] : "",
          },
          ...(ts ? { $max: { lastAt: new Date(ts * 1000) } } : {}),
        },
        { upsert: true }
      );
    } else {
      if (chat.unreadCount === -1) {
        // "mark as unread" on the phone
        await WaChat.updateOne({ userId, jid, unread: 0 }, { $set: { unread: 1 } });
      }
      if (Object.keys(set).length) await WaChat.updateOne({ userId, jid }, { $set: set });
    }
  }
}

async function saveContacts(s, contacts) {
  const B = await loadBaileys();
  const { userId } = s;
  const ops = [];
  for (const c of contacts || []) {
    if (!c?.id) continue;
    const idNorm = B.jidNormalizedUser(c.id);
    if (B.isJidGroup(idNorm)) {
      if (c.name || c.subject) {
        await WaChat.updateOne({ userId, jid: idNorm }, { $set: { name: c.name || c.subject } });
      }
      continue;
    }
    if (isSkippedJid(B, idNorm)) continue;
    const lid = B.isLidUser(idNorm) ? idNorm : c.lid ? B.jidNormalizedUser(c.lid) : "";
    const pn = c.phoneNumber && B.isPnUser(c.phoneNumber) ? B.jidNormalizedUser(c.phoneNumber) : "";
    if (lid && pn) await rememberLid(s, lid, pn);
    const jid = pn || (await canonicalJid(s, idNorm));
    const set = {};
    if (c.name) set.name = c.name;
    if (c.notify) set.notify = c.notify;
    else if (c.verifiedName) set.notify = c.verifiedName;
    if (lid) set.lid = lid;
    if (!Object.keys(set).length) continue;
    ops.push({ updateOne: { filter: { userId, jid }, update: { $set: set }, upsert: true } });
  }
  if (ops.length) await WaContact.bulkWrite(ops, { ordered: false }).catch(() => {});
}

async function saveStatusUpdates(s, updates) {
  for (const { key, update } of updates || []) {
    if (!key?.id || !key.remoteJid) continue;
    const chatJid = await canonicalJid(s, key.remoteJid, key.remoteJidAlt);
    if (update?.status != null) {
      const status = Number(update.status);
      await WaMessage.updateOne(
        { userId: s.userId, chatJid, msgId: key.id, status: { $lt: status } },
        { $set: { status } }
      );
      await WaChat.updateOne(
        { userId: s.userId, jid: chatJid, lastFromMe: true, lastStatus: { $lt: status } },
        { $set: { lastStatus: status } }
      );
    }
    if (update?.message) {
      // edits can arrive as an update carrying the new content
      await saveMessages(s, [{ key, message: update.message, messageTimestamp: update.messageTimestamp }]);
    }
  }
}

// --- connection lifecycle --------------------------------------------------

async function connect(s) {
  const B = await loadBaileys();
  const dir = sessionDir(s.userId);
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await B.useMultiFileAuthState(dir);

  let version;
  try {
    ({ version } = await B.fetchLatestBaileysVersion());
  } catch {
    /* fall back to the version bundled with Baileys */
  }

  const sock = B.default({
    ...(version ? { version } : {}),
    auth: { creds: state.creds, keys: B.makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    // Must look like a web browser: phones refuse to link "Desktop" (UWP /
    // Electron) clients by pairing code ("Couldn't link device").
    browser: B.Browsers.windows("Chrome"),
    syncFullHistory: true,
    markOnlineOnConnect: false, // keep notifications coming to the phone
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => getStoredMessage(s.userId, key),
  });
  s.sock = sock;
  s.pairRequested = false;

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on(
    "connection.update",
    safe("connection", (u) => onConnectionUpdate(s, sock, u, B))
  );
  sock.ev.on(
    "messaging-history.set",
    safe("history", async ({ chats, contacts, messages, lidPnMappings, progress }) => {
      for (const m of lidPnMappings || []) {
        await rememberLid(s, B.jidNormalizedUser(m.lid), B.jidNormalizedUser(m.pn));
      }
      await saveContacts(s, contacts);
      await saveChats(s, chats, { fromHistory: true });
      // big phones send thousands of messages per batch — write in slices
      for (let i = 0; i < (messages || []).length; i += 500) {
        await saveMessages(s, messages.slice(i, i + 500));
      }
      if (progress != null) s.historyProgress = Number(progress);
      s.historyAt = new Date();
    })
  );
  sock.ev.on(
    "messages.upsert",
    safe("messages", ({ messages, type }) => saveMessages(s, messages, { live: type === "notify" }))
  );
  sock.ev.on("messages.update", safe("status", (u) => saveStatusUpdates(s, u)));
  sock.ev.on("chats.upsert", safe("chats.upsert", (c) => saveChats(s, c, { fromHistory: true })));
  sock.ev.on("chats.update", safe("chats.update", (c) => saveChats(s, c)));
  sock.ev.on("contacts.upsert", safe("contacts", (c) => saveContacts(s, c)));
  sock.ev.on("contacts.update", safe("contacts", (c) => saveContacts(s, c)));
  sock.ev.on(
    "lid-mapping.update",
    safe("lid", (m) => rememberLid(s, B.jidNormalizedUser(m.lid), B.jidNormalizedUser(m.pn)))
  );
}

async function onConnectionUpdate(s, sock, u, B) {
  if (sock !== s.sock) return; // an old socket closing after a reconnect
  if (u.qr) {
    if (s.pairPhone) {
      // phone-number login: ask WhatsApp for an 8-character code instead of a QR
      if (!s.pairRequested) {
        s.pairRequested = true;
        try {
          const code = await sock.requestPairingCode(s.pairPhone);
          s.pairCode = String(code || "").toUpperCase();
          s.state = "pairing";
        } catch (err) {
          s.state = "error";
          s.error = `WhatsApp did not give a link code: ${err.message}`;
        }
      }
    } else {
      s.state = "qr";
      s.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 300 });
    }
  }
  if (u.connection === "open") {
    s.state = "open";
    s.qr = "";
    s.pairCode = "";
    s.error = "";
    s.retries = 0;
    const meJid = B.jidNormalizedUser(sock.user?.id || "");
    s.me = {
      jid: meJid,
      phone: meJid.split("@")[0],
      name: sock.user?.name || sock.user?.verifiedName || "",
    };
  }
  if (u.connection !== "close") return;

  const code = u.lastDisconnect?.error?.output?.statusCode;
  const R = B.DisconnectReason;
  s.sock = null;
  if (s.stopped) {
    s.state = "closed";
    return;
  }
  if (code === R.loggedOut) {
    s.state = "closed";
    s.error = "WhatsApp was logged out from your phone. Link it again to continue.";
    await wipe(s.userId);
    return;
  }
  if (code === R.connectionReplaced) {
    s.state = "closed";
    s.error =
      "This WhatsApp session was opened by another server. Only one CRM backend can be linked at a time.";
    return;
  }
  if (!sock.authState?.creds?.registered && code !== R.restartRequired) {
    // code/QR was never entered on the phone in time — wait for the user to try again
    s.state = "expired";
    s.qr = "";
    s.pairCode = "";
    return;
  }
  // network blip, server restart, or the routine restart right after scanning
  s.state = "connecting";
  const delay = code === R.restartRequired ? 0 : Math.min(30_000, 2_000 * 2 ** (s.retries || 0));
  s.retries = (s.retries || 0) + 1;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    connect(s).catch((err) => {
      s.state = "error";
      s.error = err.message;
    });
  }, delay);
}

function newSession(userId) {
  return {
    userId: String(userId),
    sock: null,
    state: "idle",
    qr: "",
    me: null,
    error: "",
    stopped: false,
    retries: 0,
    lidToPn: new Map(),
    groupNames: new Set(),
    historyProgress: null,
    pairPhone: "",
    pairCode: "",
    pairRequested: false,
  };
}

/**
 * Start (or resume) the user's session. Safe to call repeatedly.
 * With `phone`, linking uses a pairing code for that number instead of a QR.
 */
async function start(userId, { phone } = {}) {
  userId = String(userId);
  const pairPhone = phone ? normalizePhone(phone) : "";
  let s = sessions.get(userId);
  if (s && s.state === "open") return s;
  if (s && ["connecting", "qr", "pairing"].includes(s.state)) {
    // background resume (no number) or a reconnect of an approved login — leave it running
    if (!pairPhone || hasSavedLogin(userId)) return s;
    // the user asked for a code — always start over so they get a fresh one
    s.stopped = true;
    clearTimeout(s.timer);
    try {
      s.sock?.end(undefined);
    } catch {
      /* ignore */
    }
    s.sock = null;
  }
  // never reuse keys from a link that was not completed
  if (!hasSavedLogin(userId)) fs.rmSync(sessionDir(userId), { recursive: true, force: true });

  s = s || newSession(userId);
  s.stopped = false;
  s.state = "connecting";
  s.qr = "";
  s.pairCode = "";
  s.pairPhone = pairPhone || s.pairPhone || "";
  s.error = "";
  s.retries = 0;
  sessions.set(userId, s);
  try {
    await connect(s);
  } catch (err) {
    s.state = "error";
    s.error = err.message;
  }
  return s;
}

async function wipe(userId) {
  fs.rmSync(sessionDir(userId), { recursive: true, force: true });
  await Promise.all([
    WaChat.deleteMany({ userId }),
    WaMessage.deleteMany({ userId }),
    WaContact.deleteMany({ userId }),
  ]);
}

/** Unlink: logs this device out of the user's WhatsApp and deletes the mirrored chats. */
async function logout(userId) {
  userId = String(userId);
  const s = sessions.get(userId);
  if (s) {
    s.stopped = true;
    clearTimeout(s.timer);
    try {
      await s.sock?.logout();
    } catch {
      /* already disconnected */
    }
    try {
      s.sock?.end(undefined);
    } catch {
      /* ignore */
    }
    sessions.delete(userId);
  }
  await wipe(userId);
}

/** Reconnect every saved login after a server restart. */
async function restoreAll() {
  if (!fs.existsSync(SESSIONS_DIR)) return;
  const users = fs
    .readdirSync(SESSIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && hasSavedLogin(d.name))
    .map((d) => d.name);
  for (const userId of users) {
    await start(userId);
    await new Promise((r) => setTimeout(r, 1_500)); // don't hammer WhatsApp
  }
  if (users.length) console.log(`📱 WhatsApp: restoring ${users.length} linked session(s)`);
}

function getStatus(userId) {
  const s = sessions.get(String(userId));
  if (!s) {
    return { state: hasSavedLogin(userId) ? "connecting" : "idle", qr: "", me: null, error: "" };
  }
  return {
    state: s.state,
    qr: s.state === "qr" ? s.qr : "",
    pairCode: s.state === "pairing" ? s.pairCode : "",
    pairPhone: s.pairPhone || "",
    me: s.me,
    error: s.error,
    historyProgress: s.historyProgress,
  };
}

/** The linked number from the saved login, for accounts whose session isn't running. */
function savedMe(userId) {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(sessionDir(userId), "creds.json"), "utf8"));
    const id = String(creds?.me?.id || "");
    return { phone: id.split(/[:@]/)[0], name: creds?.me?.name || "" };
  } catch {
    return null;
  }
}

/**
 * Every CRM user who has linked WhatsApp (or still has chats stored), for the
 * Super Admin's account picker.
 */
async function accountsOverview() {
  const User = require("../models/User");
  const stats = await WaChat.aggregate([
    {
      $group: {
        _id: "$userId",
        chats: { $sum: 1 },
        unread: { $sum: { $cond: [{ $gt: ["$unread", 0] }, "$unread", 0] } },
        lastAt: { $max: "$lastAt" },
      },
    },
  ]);
  const byUser = new Map(stats.map((s) => [String(s._id), s]));
  const ids = new Set(byUser.keys());
  for (const [id, s] of sessions) if (s.state === "open") ids.add(id);
  if (fs.existsSync(SESSIONS_DIR)) {
    for (const d of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
      if (d.isDirectory() && hasSavedLogin(d.name)) ids.add(d.name);
    }
  }
  const valid = [...ids].filter((id) => /^[a-f0-9]{24}$/i.test(id));
  const users = await User.find({ _id: { $in: valid } }).select("name phone").lean();
  return users
    .map((u) => {
      const id = String(u._id);
      const s = sessions.get(id);
      const me = s?.me || savedMe(id);
      const st = byUser.get(id);
      return {
        userId: id,
        name: u.name,
        crmPhone: u.phone,
        whatsappPhone: me?.phone || "",
        state: s?.state || (hasSavedLogin(id) ? "connecting" : "closed"),
        chats: st?.chats || 0,
        unread: st?.unread || 0,
        lastAt: st?.lastAt || null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function requireOpen(userId) {
  const s = sessions.get(String(userId));
  if (!s || s.state !== "open" || !s.sock) {
    throw new WaLinkError("Your WhatsApp is not connected. Link it from the WhatsApp tab.", 409);
  }
  return s;
}

// --- reads -----------------------------------------------------------------

async function getStoredMessage(userId, key) {
  const B = await loadBaileys();
  const doc = await WaMessage.findOne({ userId, msgId: key.id, rawJson: { $ne: "" } })
    .select("rawJson")
    .lean();
  if (!doc) return undefined;
  try {
    return JSON.parse(doc.rawJson, B.BufferJSON.reviver).message || undefined;
  } catch {
    return undefined;
  }
}

const escapeRx = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function displayName(chat, contact) {
  if (chat.isGroup) return chat.name || "Group";
  return (
    contact?.name ||
    chat.name ||
    contact?.notify ||
    (chat.phone ? `+${chat.phone}` : "Unknown")
  );
}

async function contactsFor(userId, chats) {
  const jids = chats.filter((c) => !c.isGroup).map((c) => c.jid);
  if (!jids.length) return new Map();
  const contacts = await WaContact.find({ userId, jid: { $in: jids } }).lean();
  return new Map(contacts.map((c) => [c.jid, c]));
}

function chatOut(chat, contact) {
  return {
    jid: chat.jid,
    name: displayName(chat, contact),
    phone: chat.phone || "",
    phone10: chat.phone ? chat.phone.slice(-10) : "",
    isGroup: chat.isGroup,
    unread: chat.unread || 0,
    archived: !!chat.archived,
    lastText: chat.lastText || "",
    lastType: chat.lastType || "",
    lastFromMe: !!chat.lastFromMe,
    lastStatus: statusLabel(chat.lastStatus),
    lastAt: chat.lastAt || null,
  };
}

async function listChats(userId, { search = "", unread = false, limit = 150, before } = {}) {
  const q = { userId, lastAt: { $ne: null } };
  if (unread) q.unread = { $gt: 0 };
  if (before) q.lastAt = { $ne: null, $lt: new Date(before) };
  const term = String(search || "").trim();
  if (term) {
    const rx = new RegExp(escapeRx(term), "i");
    const matches = await WaContact.find({ userId, $or: [{ name: rx }, { notify: rx }] })
      .select("jid")
      .limit(500)
      .lean();
    q.$or = [
      { name: rx },
      { lastText: rx },
      ...(digits(term).length >= 3 ? [{ phone: new RegExp(digits(term)) }] : []),
      { jid: { $in: matches.map((m) => m.jid) } },
    ];
  }
  const chats = await WaChat.find(q)
    .sort({ lastAt: -1 })
    .limit(Math.min(Number(limit) || 150, 500))
    .lean();
  const contacts = await contactsFor(userId, chats);
  return chats.map((c) => chatOut(c, contacts.get(c.jid)));
}

async function unreadTotal(userId) {
  const [row] = await WaChat.aggregate([
    { $match: { userId: toObjectId(userId), archived: { $ne: true }, unread: { $gt: 0 } } },
    { $group: { _id: null, total: { $sum: "$unread" } } },
  ]);
  return row?.total || 0;
}

function toObjectId(id) {
  const mongoose = require("mongoose");
  return new mongoose.Types.ObjectId(String(id));
}

/** A JID, or a phone number (10-digit numbers get the default country code). */
async function resolveChatJid(userId, idOrPhone) {
  const v = String(idOrPhone || "").trim();
  if (!v) throw new WaLinkError("Chat id required");
  if (v.includes("@")) return v;
  let d = digits(v);
  if (d.length === 10) d = DEFAULT_CC() + d;
  if (d.length < 8) throw new WaLinkError("Enter a valid phone number");
  const existing = await WaChat.findOne({ userId, phone: d }).select("jid").lean();
  return existing?.jid || `${d}@s.whatsapp.net`;
}

function messageOut(m) {
  return {
    _id: String(m._id),
    msgId: m.msgId,
    fromMe: m.fromMe,
    type: m.type,
    text: m.text,
    fileName: m.fileName,
    mimetype: m.mimetype,
    hasMedia: m.hasMedia,
    status: statusLabel(m.status),
    deleted: !!m.deleted,
    edited: !!m.edited,
    senderName: m.senderName,
    sentByName: m.sentByName,
    timestamp: m.timestamp,
  };
}

async function getChat(userId, idOrPhone, { before, limit = 60 } = {}) {
  const jid = await resolveChatJid(userId, idOrPhone);
  const chat = (await WaChat.findOne({ userId, jid }).lean()) || {
    jid,
    isGroup: jid.endsWith("@g.us"),
    phone: jid.endsWith("@s.whatsapp.net") ? jid.split("@")[0] : "",
    name: "",
  };
  const contact = chat.isGroup ? null : await WaContact.findOne({ userId, jid }).lean();
  const n = Math.min(Number(limit) || 60, 200);
  const q = { userId, chatJid: jid };
  if (before) q.timestamp = { $lt: new Date(before) };
  const rows = await WaMessage.find(q)
    .sort({ timestamp: -1 })
    .limit(n + 1)
    .select("-rawJson -key")
    .lean();
  const hasMore = rows.length > n;
  const messages = rows.slice(0, n).reverse().map(messageOut);
  return { chat: chatOut(chat, contact), messages, hasMore };
}

/** Clear the unread badge and send blue ticks to the sender, like opening the chat on the phone. */
async function markRead(userId, idOrPhone) {
  const jid = await resolveChatJid(userId, idOrPhone);
  const chat = await WaChat.findOne({ userId, jid }).select("unread").lean();
  if (!chat?.unread) return;
  await WaChat.updateOne({ userId, jid }, { $set: { unread: 0 } });
  const s = sessions.get(String(userId));
  if (!s?.sock || s.state !== "open") return;
  const recent = await WaMessage.find({ userId, chatJid: jid, fromMe: false })
    .sort({ timestamp: -1 })
    .limit(Math.min(chat.unread, 50))
    .select("key")
    .lean();
  const keys = recent.map((m) => m.key).filter((k) => k?.id);
  if (keys.length) await s.sock.readMessages(keys).catch(() => {});
}

async function downloadMedia(userId, messageId) {
  const B = await loadBaileys();
  const doc = await WaMessage.findOne({ _id: messageId, userId }).lean();
  if (!doc?.rawJson) throw new WaLinkError("Media not found", 404);
  const s = sessions.get(String(userId));
  const raw = JSON.parse(doc.rawJson, B.BufferJSON.reviver);
  try {
    const buffer = await B.downloadMediaMessage(
      raw,
      "buffer",
      {},
      { logger, reuploadRequest: s?.sock ? s.sock.updateMediaMessage : undefined }
    );
    return { buffer, mimetype: doc.mimetype || "application/octet-stream", fileName: doc.fileName };
  } catch (err) {
    throw new WaLinkError(
      s?.state === "open"
        ? "This file is no longer available on WhatsApp's servers."
        : "Connect your WhatsApp to load older files.",
      410
    );
  }
}

// --- sending ---------------------------------------------------------------

async function targetJid(s, to) {
  const jid = await resolveChatJid(s.userId, to);
  if (jid.endsWith("@s.whatsapp.net")) {
    const [hit] = (await s.sock.onWhatsApp(jid).catch(() => null)) || [];
    if (hit && hit.exists === false) throw new WaLinkError("This number is not on WhatsApp");
  }
  return jid;
}

async function afterSend(s, sent, user) {
  const B = await loadBaileys();
  const [doc] = await saveMessages(s, [sent]);
  if (!doc) return null;
  await WaMessage.updateOne(
    { userId: s.userId, chatJid: doc.chatJid, msgId: doc.msgId },
    {
      $set: {
        sentByName: user?.name || "",
        // keep the content so WhatsApp can ask us to resend it (retry receipts)
        rawJson: JSON.stringify(sent, B.BufferJSON.replacer),
      },
    }
  );
  return { chatJid: doc.chatJid, msgId: doc.msgId };
}

async function sendText(userId, to, text, user) {
  const body = String(text || "").trim();
  if (!body) throw new WaLinkError("Message is empty");
  const s = requireOpen(userId);
  const jid = await targetJid(s, to);
  const sent = await s.sock.sendMessage(jid, { text: body });
  return afterSend(s, sent, user);
}

async function sendMedia(userId, to, file, caption, user) {
  if (!file?.buffer?.length) throw new WaLinkError("Attach a file");
  const s = requireOpen(userId);
  const jid = await targetJid(s, to);
  const mimetype = file.mimetype || "application/octet-stream";
  const cap = String(caption || "").trim() || undefined;
  let content;
  if (/^image\/(jpe?g|png|webp)$/.test(mimetype)) content = { image: file.buffer, caption: cap, mimetype };
  else if (mimetype.startsWith("video/")) content = { video: file.buffer, caption: cap, mimetype };
  else if (mimetype.startsWith("audio/")) content = { audio: file.buffer, mimetype };
  else
    content = {
      document: file.buffer,
      mimetype,
      fileName: file.originalname || "file",
      caption: cap,
    };
  const sent = await s.sock.sendMessage(jid, content);
  return afterSend(s, sent, user);
}

module.exports = {
  WaLinkError,
  start,
  logout,
  restoreAll,
  getStatus,
  accountsOverview,
  listChats,
  unreadTotal,
  getChat,
  markRead,
  downloadMedia,
  sendText,
  sendMedia,
};
