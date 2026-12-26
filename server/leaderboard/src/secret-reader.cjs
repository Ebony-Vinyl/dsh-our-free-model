const fs = require('node:fs');
module.exports.sub2apiAdminPassword = () => {
  const env = Object.fromEntries(
    fs.readFileSync('/opt/ofm-sub2api/secrets.env', 'utf8').split(/\r?\n/)
      .filter((line) => line.trim() && !line.trim().startsWith('#'))
      .map((line) => {
        const eq = line.indexOf('=');
        return [line.slice(0, eq).trim(), line.slice(eq + 1).trim()];
      }),
  );
  return env.ADMIN_PASSWORD;
};
