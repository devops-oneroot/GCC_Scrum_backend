const mongoose = require("mongoose");
const { PERMISSIONS, roleOf, permissionsFor, hasPermission } = require("../lib/rbac");

/**
 * The main admin (the primary seeded admin in config/migrateAdmin) — the only
 * login that always sees Meta Ads (Live) and can grant it to others.
 */
const MAIN_ADMIN_PHONE = (process.env.MAIN_ADMIN_PHONE || "9900768505").trim();

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, unique: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    role: {
      type: String,
      enum: ["sales", "admin"],
      default: "sales",
    },
    adminScope: {
      type: String,
      enum: ["all", "export"],
      default: "all",
    },
    // Meta Ads (Live) tab — only when a super admin grants it (any role)
    metaAdsAccess: { type: Boolean, default: false },
    /**
     * Super Admin = an admin with the top-level powers: always sees Meta Ads,
     * grants Meta Ads access, and is the only one who can create, change or
     * remove super admins. Kept as a flag on top of role "admin" so every
     * existing admin check keeps working for super admins.
     */
    superAdmin: { type: Boolean, default: false },
  },
  { timestamps: true }
);

/** The MAIN_ADMIN_PHONE login is always a super admin, whatever the flag says. */
function isSuperAdminUser(u) {
  return roleOf(u, MAIN_ADMIN_PHONE) === "superadmin";
}

userSchema.methods.toPublicJSON = function toPublicJSON() {
  const superAdmin = isSuperAdminUser(this);
  const permissions = permissionsFor(this, MAIN_ADMIN_PHONE);
  return {
    id: this._id.toString(),
    name: this.name,
    phone: this.phone,
    role: this.role || "sales",
    // a Super Admin is never limited to export leads
    adminScope: this.role === "admin" ? (superAdmin ? "all" : this.adminScope || "all") : undefined,
    superAdmin,
    // kept for older screens — means the same as superAdmin
    isMainAdmin: superAdmin,
    metaAdsAccess: hasPermission(permissions, PERMISSIONS.META_ADS_VIEW),
    permissions,
  };
};

const User = mongoose.model("User", userSchema);
User.MAIN_ADMIN_PHONE = MAIN_ADMIN_PHONE;
User.isSuperAdminUser = isSuperAdminUser;

module.exports = User;
