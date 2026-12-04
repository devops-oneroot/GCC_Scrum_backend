/**
 * Role-based access control — the one place that says who may do what.
 *
 * Roles (what the Users screen shows):
 *   superadmin  role "admin" + superAdmin flag (or the MAIN_ADMIN_PHONE login)
 *   admin       role "admin"
 *   sales       role "sales"
 *
 * A Super Admin holds every permission ("*"). Per-user grants (like Meta Ads
 * access) add to whatever the role gives.
 *
 * Backend: guard a router/route with requirePermission("users.manage"), or
 * check req.can("metaAds.view") inside a handler.
 * Frontend: the same list arrives as user.permissions (see toPublicJSON).
 */

const PERMISSIONS = {
  USERS_MANAGE: "users.manage", // Users & Access module
  META_ADS_VIEW: "metaAds.view", // Meta Ads (Live) tab
  META_ADS_GRANT: "metaAds.grant", // hand Meta Ads access to others
  ADMIN_ACCESS: "admin.access", // admin features (inbox, sync, all leads, follow-ups…)
  WHATSAPP_VIEW_ALL: "whatsapp.viewAll", // read every user's linked WhatsApp (read-only)
};

const ALL = "*";

const ROLE_PERMISSIONS = {
  superadmin: [ALL],
  admin: [PERMISSIONS.ADMIN_ACCESS],
  sales: [],
};

/** "superadmin" | "admin" | "sales" for a User document (or lean object). */
function roleOf(user, mainAdminPhone) {
  if (!user) return "sales";
  if (user.role === "admin") {
    return user.superAdmin || (mainAdminPhone && user.phone === mainAdminPhone)
      ? "superadmin"
      : "admin";
  }
  return "sales";
}

/** Full permission list for a user: role permissions + per-user grants. */
function permissionsFor(user, mainAdminPhone) {
  const role = roleOf(user, mainAdminPhone);
  const perms = new Set(ROLE_PERMISSIONS[role] || []);
  if (user?.metaAdsAccess) perms.add(PERMISSIONS.META_ADS_VIEW);
  return [...perms];
}

function hasPermission(perms, permission) {
  return Array.isArray(perms) && (perms.includes(ALL) || perms.includes(permission));
}

/** Express guard: 403 unless the logged-in user holds `permission`. */
function requirePermission(permission, message = "You don't have access to this") {
  return (req, res, next) => {
    if (hasPermission(req.permissions, permission)) return next();
    return res.status(403).json({ message });
  };
}

module.exports = {
  PERMISSIONS,
  ALL,
  ROLE_PERMISSIONS,
  roleOf,
  permissionsFor,
  hasPermission,
  requirePermission,
};
