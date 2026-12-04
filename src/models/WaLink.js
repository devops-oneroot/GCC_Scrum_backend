const mongoose = require("mongoose");

/**
 * Personal WhatsApp linked per CRM user (WhatsApp Web style, via QR scan).
 * Every document carries `userId`, and every query filters on it, so one
 * user never sees another user's chats.
 *
 * Chat ids are WhatsApp JIDs: "919876543210@s.whatsapp.net" for people,
 * "...@g.us" for groups, and sometimes "...@lid" (WhatsApp's privacy id) when
 * the phone number behind a contact is not known yet.
 */

const chatSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    jid: { type: String, required: true },
    lid: { type: String, default: "" },
    phone: { type: String, default: "" }, // digits incl. country code, people only
    name: { type: String, default: "" },
    isGroup: { type: Boolean, default: false },
    unread: { type: Number, default: 0 },
    archived: { type: Boolean, default: false },
    lastText: { type: String, default: "" },
    lastType: { type: String, default: "" },
    lastFromMe: { type: Boolean, default: false },
    lastStatus: { type: Number, default: 0 },
    lastAt: { type: Date },
  },
  { timestamps: true, collection: "wa_link_chats" }
);
chatSchema.index({ userId: 1, jid: 1 }, { unique: true });
chatSchema.index({ userId: 1, lastAt: -1 });
chatSchema.index({ userId: 1, phone: 1 });

const messageSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    chatJid: { type: String, required: true },
    msgId: { type: String, required: true },
    fromMe: { type: Boolean, default: false },
    key: { type: mongoose.Schema.Types.Mixed }, // WhatsApp message key (for read receipts)
    senderJid: { type: String, default: "" },
    senderName: { type: String, default: "" },
    type: { type: String, default: "text" },
    text: { type: String, default: "" },
    mimetype: { type: String, default: "" },
    fileName: { type: String, default: "" },
    hasMedia: { type: Boolean, default: false },
    status: { type: Number, default: 0 }, // 0 error · 1 pending · 2 sent · 3 delivered · 4 read · 5 played
    deleted: { type: Boolean, default: false },
    edited: { type: Boolean, default: false },
    sentByName: { type: String, default: "" }, // CRM user who sent it from the app
    timestamp: { type: Date, required: true },
    // full message (BufferJSON) — kept for media so it can be downloaded later
    rawJson: { type: String, default: "" },
  },
  { timestamps: true, collection: "wa_link_messages" }
);
messageSchema.index({ userId: 1, chatJid: 1, msgId: 1 }, { unique: true });
messageSchema.index({ userId: 1, chatJid: 1, timestamp: -1 });

const contactSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    jid: { type: String, required: true },
    lid: { type: String, default: "" },
    name: { type: String, default: "" }, // saved in the phone's address book
    notify: { type: String, default: "" }, // the contact's own WhatsApp name
  },
  { timestamps: true, collection: "wa_link_contacts" }
);
contactSchema.index({ userId: 1, jid: 1 }, { unique: true });
contactSchema.index({ userId: 1, lid: 1 });

module.exports = {
  WaChat: mongoose.models.WaChat || mongoose.model("WaChat", chatSchema),
  WaMessage: mongoose.models.WaMessage || mongoose.model("WaMessage", messageSchema),
  WaContact: mongoose.models.WaContact || mongoose.model("WaContact", contactSchema),
};
