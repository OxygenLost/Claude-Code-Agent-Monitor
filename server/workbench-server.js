/**
 * @file Runs the OpenMaus workbench without native CLI imports, automatic hook
 * installers or provider-config watchers. Keeps the normal dashboard entry intact.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { createApp, startServer } = require("./index");
const { getWorkbenchService } = require("./workbench");

async function main() {
  const app = createApp({ workbenchOnly: true });
  const service = getWorkbenchService();
  const port = Number(process.env.DASHBOARD_PORT || 4820);
  const server = await startServer(app, port, { registerServer: false });
  service.start();
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    const backstop = setTimeout(() => process.exit(1), 10000);
    backstop.unref();
    await service.stop();
    require("./websocket").closeWebSocket();
    server.close(() => {
      require("./db").db.close();
      clearTimeout(backstop);
      process.exit(0);
    });
    server.closeIdleConnections?.();
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (require.main === module)
  main().catch((error) => {
    console.error("Workbench failed to start:", error.message);
    process.exitCode = 1;
  });
module.exports = { main };
