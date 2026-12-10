import { approveIdentityRequest, initializeIdentitySetup, reopenIdentitySetup, listIdentityRequests, identityFile } from "../server/studio-identity.mjs";

const [action, id] = process.argv.slice(2);
if (!["setup", "rotate-setup-code", "reopen-setup", "list"].includes(action) && !(action === "approve" && id)) {
  console.error("Usage: node scripts/studio-identity.mjs setup | rotate-setup-code | reopen-setup | list | approve REQUEST_ID");
  process.exitCode = 1;
} else {
  try {
    const result = ["setup", "rotate-setup-code"].includes(action)
      ? await initializeIdentitySetup(identityFile(), { rotate: action === "rotate-setup-code" })
      : action === "reopen-setup" ? await reopenIdentitySetup(identityFile())
      : action === "list" ? await listIdentityRequests(identityFile()) : await approveIdentityRequest(identityFile(), id);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
