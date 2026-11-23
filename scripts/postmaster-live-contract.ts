// No credentials in CLI arguments or output. Select an existing app user only.
import { skippedPostmasterContract } from "../server/postmaster-contract";

async function main() {
  const args = process.argv.slice(2);
  if (!args.includes("--live")) {
    console.log(JSON.stringify(skippedPostmasterContract("OPT_IN_REQUIRED")));
    return;
  }
  const userId = args.find((arg) => arg.startsWith("--user-id="))?.slice("--user-id=".length);
  if (!userId) {
    console.log(JSON.stringify(skippedPostmasterContract("CONNECTION_SELECTION_REQUIRED")));
    return;
  }
  // Do not even load the database or OAuth code until explicitly opted in.
  const { pool } = await import("../server/db");
  try {
    const { storage } = await import("../server/storage");
    const { checkPostmasterConnectionContract } = await import("../server/postmaster");
    const report = await checkPostmasterConnectionContract({ live: true, userId }, storage);
    console.log(JSON.stringify(report));
    if (report.status === "failed") process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.log(JSON.stringify({ status: "failed", reason: "CHECK_SETUP_FAILED" }));
  process.exitCode = 1;
});
