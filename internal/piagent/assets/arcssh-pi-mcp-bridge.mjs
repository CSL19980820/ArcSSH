import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

export default async function register(pi) {
  const env = {};
  for (const key of ["SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "ARCSSH_MCP_BRIDGE_URL",
    "ARCSSH_MCP_BRIDGE_TOKEN", "ARCSSH_DATA_DIR", "ARCSSH_MCP_ALLOW_WRITES"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = spawn(process.env.ARCSSH_PI_MCP_PROGRAM, [], {
    env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const pending = new Map();
  let seq = 0;
  let failure;
  function close(reason) {
    failure = reason;
    for (const waiter of pending.values()) waiter.reject(reason);
    pending.clear();
    child.stdin.destroy();
    child.kill();
  }
  child.once("error", close);
  child.stdin.on("error", close);
  child.once("exit", () => close(new Error("ArcSSH MCP process exited")));
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  child.stdout.on("data", chunk => {
    buffer += decoder.write(chunk);
    let lf;
    while ((lf = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, lf);
      buffer = buffer.slice(lf + 1);
      try {
        const msg = JSON.parse(line);
        const waiter = pending.get(msg.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message));
        else waiter.resolve(msg.result);
      } catch (e) { close(e); return; }
    }
  });
  function send(method, params, notification = false) {
    if (failure) return Promise.reject(failure);
    const msg = { jsonrpc: "2.0", method, params };
    if (notification) { child.stdin.write(JSON.stringify(msg) + "\n"); return; }
    msg.id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(msg.id, { resolve, reject });
      child.stdin.write(JSON.stringify(msg) + "\n");
    });
  }
  pi.on("session_shutdown", () => close(new Error("Pi session closed")));
  try {
    await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ArcSSH Pi", version: "2" } });
    await send("notifications/initialized", {}, true);
    const allowed = new Set(JSON.parse(process.env.ARCSSH_PI_ENABLED_TOOLS));
    for (const t of (await send("tools/list", {})).tools) {
      if (!allowed.has(t.name)) continue;
      pi.registerTool({ name: t.name, label: t.name, description: t.description, parameters: t.inputSchema,
        async execute(_id, args) {
          const r = await send("tools/call", { name: t.name, arguments: args });
          if (r.isError) throw new Error(r.content.map(x => x.text).join("\n"));
          return { content: r.content, details: {} };
        }
      });
    }
    await writeFile(process.env.ARCSSH_PI_BRIDGE_READY_FILE, "ready", { flag: "wx" });
  } catch (e) { close(e); throw e; }
}
