const bcrypt = require("bcryptjs");
const User = require("../models/User");

const PRIMARY_ADMIN = {
  phone: "9900768505",
  password: "9900768505",
  name: "Haider",
  superAdmin: true,
};

const ADDITIONAL_ADMINS = [
  { phone: "8792006444", password: "8792006444", name: "Bharath", superAdmin: true },
];

const EXPORT_ONLY_ADMINS = [
  { phone: "9945969917", password: "9945969917", name: "Export Admin" },
];

async function migratePrimaryAdmin() {
  const { phone, password, name, superAdmin } = PRIMARY_ADMIN;
  const passwordHash = await bcrypt.hash(password, 10);
  let user = await User.findOne({ phone }).select("+passwordHash");

  if (!user) {
    user = await User.create({
      name,
      phone,
      passwordHash,
      role: "admin",
      superAdmin: !!superAdmin,
    });
    console.log(`Created admin user ${user.name} (${phone})`);
    return;
  }

  user.name = name;
  user.role = "admin";
  user.superAdmin = !!superAdmin;
  user.passwordHash = passwordHash;
  await user.save();

  console.log(`Admin access enabled for ${user.name} (${phone})`);
}

async function migrateAdditionalAdmins() {
  for (const { phone, password, name, superAdmin } of ADDITIONAL_ADMINS) {
    let user = await User.findOne({ phone }).select("+passwordHash");

    if (!user) {
      const passwordHash = await bcrypt.hash(password, 10);
      user = await User.create({
        name,
        phone,
        passwordHash,
        role: "admin",
        superAdmin: !!superAdmin,
      });
      console.log(`Created admin user ${user.name} (${phone})`);
      continue;
    }

    user.role = "admin";
    await user.save();
    console.log(`Admin access enabled for ${user.name} (${phone})`);
  }
}

async function migrateExportOnlyAdmins() {
  for (const { phone, password, name } of EXPORT_ONLY_ADMINS) {
    let user = await User.findOne({ phone }).select("+passwordHash");

    if (!user) {
      const passwordHash = await bcrypt.hash(password, 10);
      user = await User.create({
        name,
        phone,
        passwordHash,
        role: "admin",
        adminScope: "export",
      });
      console.log(`Created export-only admin ${user.name} (${phone})`);
      continue;
    }

    user.name = name;
    user.role = "admin";
    user.adminScope = "export";
    if (password) {
      user.passwordHash = await bcrypt.hash(password, 10);
    }
    await user.save();
    console.log(`Export-only admin access enabled for ${user.name} (${phone})`);
  }
}

async function migrateAdmin() {
  await migratePrimaryAdmin();
  await migrateAdditionalAdmins();
  await migrateExportOnlyAdmins();
}

module.exports = migrateAdmin;
