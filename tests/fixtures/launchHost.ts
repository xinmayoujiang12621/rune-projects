import { startLaunchServer } from "../../src/node/core/launchBridge.ts";
import { launchLocalSupervisor } from "../../src/node/core/services.ts";

// 测试夹具：模拟「扩展宿主」进程——开拉起端点并在本进程里拉起监督进程。
const server = await startLaunchServer(async (config) => {
  process.stderr.write(`launched:${config.serviceId}\n`);
  return launchLocalSupervisor(config);
}, { owner: "extension-host" });
process.stdout.write(`${JSON.stringify(server.endpoint)}\n`);
setInterval(() => {}, 1000);
