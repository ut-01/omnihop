// Most fixtures are local files, which replay and record refuse unless the security policy
// opts in. A test says so explicitly: `security` for runFlow()/verifyFlow()/recordSite(),
// allowFileUrls() for anything that loads the policy itself (the CLI, record(), verify(),
// play()). The latter writes the throwaway HOME's ~/.omnihop/security.json.
require('./temp-home');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const security = Object.freeze({ allowFileUrls: true });

function allowFileUrls() {
  const dir = path.join(os.homedir(), '.omnihop');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'security.json'), JSON.stringify(security));
}

module.exports = { security, allowFileUrls };
