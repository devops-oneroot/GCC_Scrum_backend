const express = require("express");
const multer = require("multer");
const wa = require("../services/waLinkService");
const User = require("../models/User");
const { PERMISSIONS, requirePermission } = require("../lib/rbac");

/**
 * The logged-in user's own WhatsApp (linked by QR). Mounted behind requireAuth;
 * Handlers act on req.userId's own session; read-only views of another
 * user's chats are allowed for whatsapp.viewAll (Super Admin) via ?user=<id>.
 */
const router = express.Router();

const BLOCKED = /\.(exe|bat|cmd|sh|msi|com|scr|ps1|vbs|jar)$/i;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024 }, // WhatsApp's own ceiling for most media
  fileFilter: (_req, file, cb) =>
    BLOCKED.test(file.originalname || "")
      ? cb(new Error("That file type can't be sent"))
      : cb(null, true),
});

/**
 * Whose WhatsApp a READ request is for. Default: the caller's own.
 * `?user=<id>` (another user's) needs the whatsapp.viewAll permission (Super Admin).
 * Writes (send, mark read, unlink) never take this — they always act on the caller.
 */
function viewTarget(req) {
  const asUser = String(req.query.user || "").trim();
  if (!asUser || asUser === String(req.userId)) return req.userId;
  if (!req.can(PERMISSIONS.WHATSAPP_VIEW_ALL)) {
    throw new wa.WaLinkError("You can only see your own WhatsApp", 403);
  }
  if (!/^[a-f0-9]{24}$/i.test(asUser)) throw new wa.WaLinkError("Unknown user", 400);
  return asUser;
}

const fail = (res, err, fallback) => {
  const status = err.status || 500;
  if (status >= 500) console.error("[wa-link]", err.message);
  res.status(status).json({ message: err.status ? err.message : fallback });
};

router.get("/status", async (req, res) => {
  try {
    let status = wa.getStatus(req.userId);
    // a saved login that isn't running yet (e.g. restore failed) — resume it
    if (status.state === "connecting") {
      await wa.start(req.userId);
      status = wa.getStatus(req.userId);
    }
    res.json(status);
  } catch (err) {
    fail(res, err, "Could not read WhatsApp status");
  }
});

router.post("/connect", async (req, res) => {
  try {
    // link by phone number (pairing code) — defaults to the CRM user's own mobile
    let phone = String(req.body?.phone || "").trim();
    if (!phone) {
      const user = await User.findById(req.userId).select("phone").lean();
      phone = user?.phone || "";
    }
    await wa.start(req.userId, { phone });
    res.json(wa.getStatus(req.userId));
  } catch (err) {
    fail(res, err, "Could not start WhatsApp");
  }
});

router.post("/logout", async (req, res) => {
  try {
    await wa.logout(req.userId);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, "Could not unlink WhatsApp");
  }
});

router.get("/unread", async (req, res) => {
  try {
    res.json({ unread: await wa.unreadTotal(req.userId) });
  } catch (err) {
    fail(res, err, "Could not count unread chats");
  }
});

// Super Admin: every user's linked WhatsApp, for the account picker
router.get(
  "/accounts",
  requirePermission(PERMISSIONS.WHATSAPP_VIEW_ALL, "Only a Super Admin can see all WhatsApp accounts"),
  async (_req, res) => {
    try {
      res.json({ accounts: await wa.accountsOverview() });
    } catch (err) {
      fail(res, err, "Could not load WhatsApp accounts");
    }
  }
);

router.get("/chats", async (req, res) => {
  try {
    const chats = await wa.listChats(viewTarget(req), {
      search: req.query.search,
      unread: req.query.unread === "1",
      limit: req.query.limit,
      before: req.query.before,
    });
    res.json({ chats });
  } catch (err) {
    fail(res, err, "Could not load chats");
  }
});

router.get("/chats/:id", async (req, res) => {
  try {
    res.json(
      await wa.getChat(viewTarget(req), req.params.id, {
        before: req.query.before,
        limit: req.query.limit,
      })
    );
  } catch (err) {
    fail(res, err, "Could not load the chat");
  }
});

router.post("/chats/:id/read", async (req, res) => {
  try {
    await wa.markRead(req.userId, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, "Could not mark the chat read");
  }
});

router.post("/send", async (req, res) => {
  try {
    const out = await wa.sendText(req.userId, req.body?.to, req.body?.text, {
      name: req.userName,
    });
    res.json(out);
  } catch (err) {
    fail(res, err, "Message not sent");
  }
});

router.post("/send-media", upload.single("file"), async (req, res) => {
  try {
    const out = await wa.sendMedia(req.userId, req.body?.to, req.file, req.body?.caption, {
      name: req.userName,
    });
    res.json(out);
  } catch (err) {
    fail(res, err, "File not sent");
  }
});

router.get("/media/:messageId", async (req, res) => {
  try {
    const { buffer, mimetype, fileName } = await wa.downloadMedia(
      viewTarget(req),
      req.params.messageId
    );
    res.setHeader("Content-Type", mimetype);
    res.setHeader("Cache-Control", "private, max-age=86400");
    if (fileName) {
      res.setHeader(
        "Content-Disposition",
        `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`
      );
    }
    res.send(buffer);
  } catch (err) {
    fail(res, err, "Could not load the file");
  }
});

module.exports = router;
