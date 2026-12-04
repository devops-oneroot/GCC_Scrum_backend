const express = require("express");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const { PERMISSIONS, requirePermission } = require("../lib/rbac");

const router = express.Router();

const normalizePhone = (p) => String(p || "").replace(/\D/g, "").trim();

/** UI role → stored fields. "superadmin" is an admin with the superAdmin flag. */
function roleFields(role) {
  if (role === "superadmin") return { role: "admin", superAdmin: true, adminScope: "all" };
  if (role === "admin") return { role: "admin", superAdmin: false };
  if (role === "sales") return { role: "sales", superAdmin: false };
  return null;
}

const SUPER_ONLY = "Only a Super Admin can do that";

// Users & Access is a Super Admin-only module.
router.use(requirePermission(PERMISSIONS.USERS_MANAGE, "Only a Super Admin can manage users"));

// GET /api/users — list all users
router.get("/", async (_req, res) => {
  try {
    const users = await User.find().sort({ createdAt: -1 });
    res.json({ users: users.map((u) => u.toPublicJSON()) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// POST /api/users — create a new login
router.post("/", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const phone = normalizePhone(req.body.phone);
    const password = String(req.body.password || "").trim();
    const fields = roleFields(req.body.role) || roleFields("sales");
    if (fields.superAdmin && !req.isSuperAdmin) return res.status(403).json({ message: SUPER_ONLY });

    if (!name) return res.status(400).json({ message: "Name is required" });
    if (!phone || phone.length < 10)
      return res.status(400).json({ message: "Valid phone (min 10 digits) required" });
    if (!password || password.length < 6)
      return res.status(400).json({ message: "Password must be at least 6 characters" });

    const existing = await User.findOne({ phone });
    if (existing)
      return res.status(409).json({ message: "That phone number already has a login" });

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({ name, phone, passwordHash, ...fields });
    res.status(201).json({ user: user.toPublicJSON() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// PATCH /api/users/:id — update name / role / reset password
router.patch("/:id", async (req, res) => {
  try {
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ message: "User not found" });
    const targetIsSuper = User.isSuperAdminUser(target);
    // a plain admin can't touch a super admin's login at all
    if (targetIsSuper && !req.isSuperAdmin) return res.status(403).json({ message: SUPER_ONLY });

    const update = {};
    if (req.body.name) update.name = String(req.body.name).trim();
    if (req.body.role) {
      const fields = roleFields(req.body.role);
      if (!fields) return res.status(400).json({ message: "Unknown role" });
      if (fields.superAdmin && !req.isSuperAdmin) return res.status(403).json({ message: SUPER_ONLY });
      if (targetIsSuper && !fields.superAdmin) {
        if (target.phone === User.MAIN_ADMIN_PHONE)
          return res.status(400).json({ message: "The main admin is always a Super Admin" });
        if (req.params.id === req.userId)
          return res.status(400).json({ message: "You can't remove your own Super Admin access" });
      }
      Object.assign(update, fields);
    }
    if (typeof req.body.metaAdsAccess === "boolean") {
      // only super admins hand out Meta Ads access
      if (!req.can(PERMISSIONS.META_ADS_GRANT))
        return res.status(403).json({ message: "Only a Super Admin can change Meta Ads access" });
      update.metaAdsAccess = req.body.metaAdsAccess;
    }
    if (req.body.password) {
      if (String(req.body.password).length < 6)
        return res.status(400).json({ message: "Password must be at least 6 characters" });
      update.passwordHash = await bcrypt.hash(String(req.body.password), 10);
    }
    // Don't let an admin strip their own admin role (avoid lock-out).
    if (req.params.id === req.userId && update.role === "sales") {
      return res.status(400).json({ message: "You can't remove your own admin access" });
    }
    const user = await User.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ user: user.toPublicJSON() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// DELETE /api/users/:id — remove a login
router.delete("/:id", async (req, res) => {
  try {
    if (req.params.id === req.userId)
      return res.status(400).json({ message: "You can't delete your own account" });
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.phone === User.MAIN_ADMIN_PHONE)
      return res.status(400).json({ message: "The main admin can't be removed" });
    if (User.isSuperAdminUser(target) && !req.isSuperAdmin)
      return res.status(403).json({ message: SUPER_ONLY });
    await User.deleteOne({ _id: target._id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
