"use strict";

// Local bootstrap only. Copy compatible password hashes without reading plaintext passwords.
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { WebAccounts } = require("../shared/security/web-accounts.js");
const { defaultLocalRoot, requireOutsideProject } = require("../shared/config.js");

function main(args = process.argv.slice(2)) {
  if (args.length !== 2 || args[0] !== "--import-from") throw new Error("用法：node scripts/manage-web-admin.js --import-from <现有项目账号数据库>");
  const filename = path.resolve(args[1]);
  const source = new DatabaseSync(filename, { readOnly: true });
  const target = new WebAccounts(requireOutsideProject(path.join(defaultLocalRoot(), "web", "accounts.sqlite3"), "网页账号"));
  try {
    const admins = source.prepare("SELECT username,display_name,password_hash FROM accounts WHERE role='admin' AND enabled=1").all();
    if (!admins.length) throw new Error("来源项目没有启用的管理员。");
    if (admins.length !== 1) throw new Error("每个项目只允许一位管理员，请先核对来源账号。");
    for (const account of admins) target.importAdmin({ username: account.username, display_name: account.display_name, passwordHash: account.password_hash });
    process.stdout.write(`${JSON.stringify({ success: true, administrators: admins.length, existingPasswordsPreserved: true })}\n`);
  } finally { source.close(); target.close(); }
}
if (require.main === module) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
