import { AgentOs } from "@rivet-dev/agentos-core";
const mode = process.argv[2];
const vm = await AgentOs.create({ defaultSoftware: false });
await vm.javascript.execute("1");
if (mode === "dispose-then-kill") await vm.dispose();
console.log(`ready ${process.pid}`);
process.kill(process.pid, "SIGKILL");
