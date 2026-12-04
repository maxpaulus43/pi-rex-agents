import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import extension, { parseAgentFile, parseHandoff, piCommand, rexPath, sumUsage } from "./index.ts";

test("agent files parse, and scouts are read-only", () => {
  const scout = parseAgentFile(readFileSync(new URL("./agents/scout.md", import.meta.url), "utf8"), "x");
  assert.equal(scout.kind, "scout");
  assert.equal(scout.model, undefined);
  assert.ok(scout.tools?.length, "the built-in scout declares its allowlist");
  const worker = parseAgentFile(readFileSync(new URL("./agents/worker.md", import.meta.url), "utf8"), "x");
  assert.equal(worker.kind, "worker");
  assert.equal(worker.model, undefined);

  const custom = parseAgentFile("---\ntools: [read, bash]\n---\nhi", "fallback");
  assert.deepEqual([custom.name, custom.kind, custom.tools, custom.prompt], ["fallback", "worker", ["read", "bash"], "hi"]);

  const cmd = piCommand({ name: "ada", id: "id1", def: scout, model: scout.model, placement: "split" }, "find X", "/ext.ts");
  const tools = cmd[cmd.indexOf("--tools") + 1].split(",");
  const fallback = piCommand({ name: "ada", id: "id1", def: { ...scout, tools: undefined }, placement: "split" }, undefined);
  assert.equal(tools.join(","), fallback[fallback.indexOf("--tools") + 1]);
  for (const t of ["bash", "edit", "write", "agent_spawn"]) assert.ok(!tools.includes(t), t);
  assert.ok(tools.includes("web_search") && tools.includes("ask_parent"));
  assert.ok(cmd.includes("--no-mcp"));
  assert.deepEqual(cmd.slice(-2), ["--", "find X"]);

  const w = piCommand({ name: "bo", id: "id2", def: worker, placement: "split" }, undefined);
  assert.ok(!w.includes("--tools") && !w.includes("--no-mcp") && !w.includes("--"));
  assert.deepEqual(w.slice(0, 4), ["pi", "--session-id", "id2", "--name"]);
  // No `env` prefix: Windows has no env binary.
  assert.ok(!w.includes("env"));
  assert.equal(w[w.indexOf("--rex-agent-result") + 1], "id2");
  const withResult = piCommand({ name: "bo", id: "id2", resultId: "res-1", def: worker, placement: "split" }, undefined);
  assert.equal(withResult[withResult.indexOf("--rex-agent-result") + 1], "res-1");
});

test("a child pi reads its result id from argv, so it needs no env vars", (t) => {
  const saved = process.argv.slice();
  t.after(() => {
    process.argv.length = 0;
    process.argv.push(...saved);
  });
  const toolNames = () => {
    const names = [];
    extension({ registerFlag() {}, on() {}, registerTool: (tool) => names.push(tool.name), appendEntry() {}, exec() {} });
    return names;
  };
  assert.ok(!toolNames().includes("ask_parent"), "a plain pi has no ask_parent tool");
  process.argv.push("--rex-agent-result", "res-1");
  assert.ok(toolNames().includes("ask_parent"), "a spawned subagent does");
});

test("rex resolves on Windows, where REX_BIN_DIR holds only the server", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-rex-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);

  // Nothing to find: fall back to PATH lookup.
  assert.equal(rexPath({ REX_BIN_DIR: bin }, true), "rex");
  assert.equal(rexPath({}, true), "rex");

  // Windows layout: bin holds rex-server.exe, rex.exe lives one directory up.
  writeFileSync(join(root, "rex.exe"), "");
  assert.equal(rexPath({ REX_BIN_DIR: bin }, true), join(root, "rex.exe"));

  writeFileSync(join(bin, "rex.exe"), "");
  assert.equal(rexPath({ REX_BIN_DIR: bin }, true), join(bin, "rex.exe"));

  // POSIX keeps the extension-less name in REX_BIN_DIR.
  writeFileSync(join(bin, "rex"), "");
  assert.equal(rexPath({ REX_BIN_DIR: bin }, false), join(bin, "rex"));
});

test("local floats target the parent pane's tab, not the active tab", async (t) => {
  // Rex sets REX_BLOCK but no REX_SESSION; the session comes from `rex whoami`.
  const env = { REX_BLOCK: "block:parent" };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const watcher = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
  t.mock.method(childProcess, "spawn", () => watcher);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    watcher.stdout.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let spawnAgent;
  const calls = [];
  extension({
    on() {},
    registerFlag() {},
    appendEntry() {},
    registerTool: (tool) => { if (tool.name === "agent_spawn") spawnAgent = tool.execute; },
    async exec(_bin, [command, ...rest]) {
      if (command === "whoami") return { code: 0, stdout: JSON.stringify({ session_id: "session:test" }) };
      const [method, json] = rest.slice(3);
      assert.equal(rest[2], "session:test");
      const body = JSON.parse(json);
      calls.push(method);
      let result = {};
      if (method === "session.describe_block") {
        assert.equal(body.block_id, env.REX_BLOCK);
        result = { block: { window_id: "window:A" } };
      } else if (method === "session.new_layer") {
        assert.equal(body.window_id, "window:A"); // Without this, Rex would use the active tab B.
        assert.equal(body.focus, false);
        result = { block_ids: ["block:child"], layer_id: "layer:child" };
      }
      return { code: 0, stdout: JSON.stringify(result) };
    },
  });
  const result = await spawnAgent("", { task: "test" }, undefined, undefined, { isProjectTrusted: () => false });
  assert.match(result.content[0].text, /minimized float/);
  assert.deepEqual(calls, ["session.describe_block", "session.new_layer", "session.set_layer_state"]);
});

test("parallel spawns reserve the first unused name for each definition", async () => {
  const tools = new Map();
  const pending = [];
  extension({
    on() {},
    registerFlag() {},
    registerTool: (tool) => tools.set(tool.name, tool),
    exec: () => new Promise((_, reject) => pending.push(reject)),
  });
  const ctx = { isProjectTrusted: () => false };
  const spawn = (agent, name) => tools.get("agent_spawn").execute("", { agent, name, host: "test", task: "test" }, undefined, undefined, ctx);
  const scout1 = assert.rejects(spawn("scout"), /launch failed/);
  const scout2 = assert.rejects(spawn("scout"), /launch failed/);
  const worker1 = assert.rejects(spawn("worker"), /launch failed/);
  const duplicates = [
    assert.rejects(spawn("scout", "scout-1"), /Name "scout-1" is taken/),
    assert.rejects(spawn("scout", "scout-2"), /Name "scout-2" is taken/),
    assert.rejects(spawn("worker", "worker-1"), /Name "worker-1" is taken/),
  ];
  for (const reject of pending.splice(0)) reject(new Error("launch failed"));
  await Promise.all([scout1, scout2, worker1, ...duplicates]);
  const retry = assert.rejects(spawn("scout", "scout-1"), /launch failed/);
  pending[0](new Error("launch failed"));
  await retry;
});

test("child usage sums per model, and the handoff stays readable from older children", () => {
  const u = (input, total, extra = {}) => ({ input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, ...extra, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } });
  const msg = (message) => ({ type: "message", message });
  const sums = sumUsage([
    msg({ role: "user", content: "hi" }),
    msg({ role: "assistant", provider: "a", model: "m", usage: u(10, 0.1, { reasoning: 2 }) }),
    msg({ role: "assistant", provider: "a", model: "m", usage: u(20, 0.2) }),
    msg({ role: "toolResult" }),
    { type: "usage", kind: "subagent", provider: "b", model: "n", usage: u(5, 0.05) },
    { type: "compaction", usage: u(7, 0.07) },
  ]);
  assert.deepEqual(sums.map((s) => [`${s.provider}/${s.model}`, s.usage.input, s.usage.totalTokens, s.usage.reasoning]), [
    ["a/m", 30, 32, 2],
    ["b/n", 5, 6, undefined],
    ["Tools/summaries", 7, 8, undefined],
  ]);
  assert.ok(Math.abs(sums[0].usage.cost.total - 0.3) < 1e-12);

  assert.deepEqual(parseHandoff(JSON.stringify({ text: "done", usage: [...sums, { bogus: 1 }] })), { text: "done", usage: sums });
  assert.deepEqual(parseHandoff("plain reply"), { text: "plain reply", usage: [] });
  assert.deepEqual(parseHandoff('{"not":"a handoff"}'), { text: '{"not":"a handoff"}', usage: [] });
});
