const express = require("express");
const ResortLead = require("../models/ResortLead");
const MetaAdLeadFollowUp = require("../models/MetaAdLeadFollowUp");
const ResortActivity = require("../models/ResortActivity");

const router = express.Router();

const OPEN_STATUSES = ["new", "ongoing"];
const UPCOMING_DAYS = 7;
const MAX_ITEMS = 500;

const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const WHAT = {
  followup_done: "Follow-up (sheet)",
  status_changed: "Status changed",
  followup_set: "Follow-up date set",
  note_added: "Note added",
  reminder_done: "Follow-up marked done",
};

/** activity that counts as a follow-up, and who gets the credit */
const FOLLOW_UP_MATCH = {
  $or: [
    { source: "sync", type: { $in: ["followup_done", "status_changed"] } },
    { source: "user", type: { $in: ["followup_set", "note_added", "reminder_done"] } },
  ],
};
const AGENT_OF = { $cond: [{ $eq: ["$source", "user"] }, "$userName", "$salesExec"] };

/** IST calendar day of a date, "YYYY-MM-DD" */
const istDay = (d) => new Date(d.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);

/**
 * GET /api/notifications?exec=
 *
 * Follow-ups that are missed (due time has passed) or coming up in the next
 * week, from CRM enquiries and — for users with Meta Ads access — Meta Ads
 * leads (follow-ups set in that tab).
 *
 * An enquiry is due on its reminder (nextFollowUpAt) when one is set — those
 * show however late they are. Without a reminder it falls back to the booking
 * date, like the Follow up board, but only within a week either side: years of
 * stale booking dates would otherwise drown the real misses.
 *
 * Sales users only ever get their own leads; admins get everyone's and can
 * narrow to one person with ?exec=.
 */
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const until = new Date(now.getTime() + UPCOMING_DAYS * 86400000);
    const bookingFrom = new Date(now.getTime() - UPCOMING_DAYS * 86400000);
    const exec = req.isAdmin ? String(req.query.exec || "").trim() : req.userName || "";
    const ownerRx = exec ? new RegExp(`^${escapeRx(exec)}$`, "i") : null;

    const enquiryFilter = {
      status: { $in: OPEN_STATUSES },
      reminderDone: { $ne: true },
      $or: [
        { nextFollowUpAt: { $ne: null, $lte: until } },
        { nextFollowUpAt: null, bookingDate: { $gte: bookingFrom, $lte: until } },
      ],
    };
    if (ownerRx) enquiryFilter.salesExec = ownerRx;

    const metaFilter = {
      stage: { $nin: ["won", "lost"] },
      nextFollowUpAt: { $ne: null, $lte: until },
    };
    if (ownerRx) metaFilter.assignedTo = ownerRx;

    const [enquiries, metaLeads] = await Promise.all([
      ResortLead.find(enquiryFilter).limit(MAX_ITEMS).lean(),
      req.metaAdsAccess
        ? MetaAdLeadFollowUp.find(metaFilter).select("-history").sort({ nextFollowUpAt: 1 }).limit(MAX_ITEMS).lean()
        : [],
    ]);

    const items = [
      ...enquiries.map((l) => ({
        source: "enquiry",
        id: String(l._id),
        ref: l.leadId,
        name: l.clientName,
        company: l.companyName || "",
        phone: l.contactNo,
        about: l.query,
        owner: l.salesExec && !/^unassigned$/i.test(l.salesExec) ? l.salesExec : "",
        stage: l.status,
        note: l.internalNote || l.lastInteraction || "",
        // "reminder" = a follow-up someone set; "booking" = the event date
        kind: l.nextFollowUpAt ? "reminder" : "booking",
        dueAt: l.nextFollowUpAt || l.bookingDate,
        lead: l, // so the enquiry drawer can open straight from the list
      })),
      ...metaLeads.map((f) => ({
        source: "meta",
        id: f.metaLeadId,
        ref: "",
        name: f.name,
        company: "",
        phone: f.phone,
        about: f.campaignName,
        owner: f.assignedTo,
        stage: f.stage,
        note: f.lastNote,
        kind: "reminder",
        dueAt: f.nextFollowUpAt,
        createdAt: f.createdAt,
      })),
    ];

    const today = istDay(now);
    for (const it of items) {
      const due = new Date(it.dueAt);
      const day = istDay(due);
      // booking dates carry no time, so they're only missed once the day is over
      const late = it.kind === "booking" ? day < today : due < now;
      it.bucket = late ? "missed" : day === today ? "today" : "upcoming";
    }
    // missed: most recent first; the rest: soonest first
    items.sort((a, b) =>
      a.bucket === "missed" && b.bucket === "missed"
        ? new Date(b.dueAt) - new Date(a.dueAt)
        : new Date(a.dueAt) - new Date(b.dueAt)
    );

    const counts = { missed: 0, today: 0, upcoming: 0 };
    for (const it of items) counts[it.bucket]++;

    res.json({ now, scope: exec || "all", counts, items });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/**
 * GET /api/notifications/agents?source=enquiry|meta — admins only.
 *
 * Each agent's most recent follow-up plus how many they did today and in the
 * last 7 days. A follow-up is:
 *  - a sheet row where the follow-up count went up / interaction changed
 *    (followup_done) or the status moved — credited to the row's sales exec;
 *  - a reminder, note or "done" tick in the CRM — credited to the login;
 *  - an update on a Meta Ads lead — credited to the login.
 */
router.get("/agents", async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ message: "Admin only" });
  try {
    const now = new Date();
    const todayStart = new Date(`${istDay(now)}T00:00:00.000+05:30`);
    const weekStart = new Date(now.getTime() - 7 * 86400000);

    const src = String(req.query.source || "");
    const [enquiryRows, metaRows] = await Promise.all([
      src === "meta" ? [] : ResortActivity.aggregate([
        { $match: FOLLOW_UP_MATCH },
        { $addFields: { agent: AGENT_OF } },
        { $match: { agent: { $nin: ["", null, "Unassigned", "unassigned"] } } },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: { $toLower: "$agent" },
            name: { $first: "$agent" },
            at: { $first: "$createdAt" },
            leadId: { $first: "$leadId" },
            clientName: { $first: "$clientName" },
            type: { $first: "$type" },
            detail: { $first: "$detail" },
            today: { $sum: { $cond: [{ $gte: ["$createdAt", todayStart] }, 1, 0] } },
            week: { $sum: { $cond: [{ $gte: ["$createdAt", weekStart] }, 1, 0] } },
          },
        },
      ]),
      src === "enquiry" ? [] : MetaAdLeadFollowUp.aggregate([
        { $unwind: "$history" },
        { $match: { "history.by": { $nin: ["", null] } } },
        { $sort: { "history.at": -1 } },
        {
          $group: {
            _id: { $toLower: "$history.by" },
            name: { $first: "$history.by" },
            at: { $first: "$history.at" },
            clientName: { $first: "$name" },
            stage: { $first: "$history.stage" },
            note: { $first: "$history.note" },
            today: { $sum: { $cond: [{ $gte: ["$history.at", todayStart] }, 1, 0] } },
            week: { $sum: { $cond: [{ $gte: ["$history.at", weekStart] }, 1, 0] } },
          },
        },
      ]),
    ]);

    const agents = new Map();
    const merge = (key, row) => {
      const cur = agents.get(key);
      if (!cur) return agents.set(key, row);
      cur.today += row.today;
      cur.week += row.week;
      if (new Date(row.last.at) > new Date(cur.last.at)) cur.last = row.last;
      if (cur.name[0] !== cur.name[0].toUpperCase()) cur.name = row.name;
    };
    for (const r of enquiryRows) {
      merge(r._id, {
        name: r.name,
        today: r.today,
        week: r.week,
        last: {
          at: r.at,
          source: "enquiry",
          ref: r.leadId,
          clientName: r.clientName,
          what: WHAT[r.type] || r.type,
          detail: r.detail,
        },
      });
    }
    for (const r of metaRows) {
      merge(r._id, {
        name: r.name,
        today: r.today,
        week: r.week,
        last: {
          at: r.at,
          source: "meta",
          ref: "",
          clientName: r.clientName,
          what: "Meta Ads follow-up",
          detail: [r.stage, r.note].filter(Boolean).join(" · "),
        },
      });
    }

    res.json({
      agents: [...agents.values()].sort((a, b) => new Date(b.last.at) - new Date(a.last.at)),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/**
 * GET /api/notifications/agents/:name/recent?source=enquiry|meta — admins only.
 * One agent's (or, with name "__all", the whole team's) latest follow-ups,
 * newest first.
 */
router.get("/agents/:name/recent", async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ message: "Admin only" });
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    // "__all" = the whole team
    const all = req.params.name === "__all";
    const rx = all ? null : new RegExp(`^${escapeRx(req.params.name.trim())}$`, "i");
    const src = String(req.query.source || "");

    const [acts, meta] = await Promise.all([
      src === "meta" ? [] : ResortActivity.aggregate([
        { $match: FOLLOW_UP_MATCH },
        { $addFields: { agent: AGENT_OF } },
        { $match: { agent: rx || { $nin: ["", null, "Unassigned", "unassigned"] } } },
        { $sort: { createdAt: -1 } },
        { $limit: limit },
      ]),
      src === "enquiry" ? [] : MetaAdLeadFollowUp.aggregate([
        { $unwind: "$history" },
        { $match: { "history.by": rx || { $nin: ["", null] } } },
        { $sort: { "history.at": -1 } },
        { $limit: limit },
      ]),
    ]);

    const items = [
      ...acts.map((a) => ({
        agent: a.agent,
        at: a.createdAt,
        source: "enquiry",
        ref: a.leadId,
        clientName: a.clientName,
        what: WHAT[a.type] || a.type,
        detail: a.detail,
      })),
      ...meta.map((m) => ({
        agent: m.history.by,
        at: m.history.at,
        source: "meta",
        ref: "",
        clientName: m.name,
        what: "Meta Ads follow-up",
        detail: [m.history.stage, m.history.note].filter(Boolean).join(" · "),
      })),
    ]
      .sort((x, y) => new Date(y.at) - new Date(x.at))
      .slice(0, limit);

    res.json({ items });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
