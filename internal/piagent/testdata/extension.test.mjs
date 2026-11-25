import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, access, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

test("provider keys stay with Pi, Unicode separators survive MCP framing", async t => {
  const dir = await mkdtemp(join(tmpdir(), "arcssh-extension-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ready = join(dir, "ready");
  process.env.PROVIDER_TEST_SECRET = "test-only";
  process.env.ARCSSH_PI_ENABLED_TOOLS = '["arcssh_list_hosts"]';
  process.env.ARCSSH_PI_BRIDGE_READY_FILE = ready;
  process.env.ARCSSH_PI_MCP_PROGRAM = "fixture.exe";
  const events = [];
  const original = childProcess.spawn;
  t.after(() => { childProcess.spawn = original; syncBuiltinESMExports(); });
  const text = "甲\u2028乙\u2029丙";
  childProcess.spawn = (program, args, {env}) => {
    assert.equal(program, "fixture.exe");
    const allowed = new Set(["SYSTEMROOT","COMSPEC","TEMP","TMP","ARCSSH_MCP_BRIDGE_URL",
      "ARCSSH_MCP_BRIDGE_TOKEN","ARCSSH_DATA_DIR","ARCSSH_MCP_ALLOW_WRITES"]);
    for (const key of Object.keys(env)) assert.ok(allowed.has(key), key);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => {events.push("shutdown"); return true};
    child.stdin = new Writable({ write(chunk, _enc, done) {
      const req = JSON.parse(chunk.toString());
      events.push(req.method);
      if (req.id !== undefined) {
        const result = req.method === "tools/list" ? {tools: [
          {name:"arcssh_list_hosts",inputSchema:{type:"object"}},{name:"unlisted"}]}
          : req.method === "tools/call" ? {content:[{type:"text",text}]} : {};
        const data = Buffer.from(JSON.stringify({id:req.id, jsonrpc:"2.0",result})+"\n");
        for (const byte of data) child.stdout.write(Buffer.from([byte]));
      }
      done();
    }});
    return child;
  };
  syncBuiltinESMExports();
  const {default:register} = await import("../assets/arcssh-pi-mcp-bridge.mjs");
  let tool, close;
  await register({on(_name, fn){close=fn},registerTool(value){assert.equal(tool,undefined);tool=value}});
  await access(ready);
  assert.deepEqual(events,["initialize","notifications/initialized","tools/list"]);
  assert.equal((await tool.execute("1",{})).content[0].text,text);
  close();
  assert.equal(events.at(-1),"shutdown");
});
