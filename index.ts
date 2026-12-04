import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { StringEnum, type Usage } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { MouseRegion, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Rex puts the CLI in REX_BIN_DIR on macOS/Linux, but on Windows that folder only holds
 * rex-server.exe — rex.exe sits one level up (or on PATH). Use the first that exists.
 */
export function rexPath(env: NodeJS.ProcessEnv = process.env, win = process.platform === "win32"): string {
  const bin = env.REX_BIN_DIR;
  if (!bin) return "rex";
  const names = win ? ["rex.exe", "rex.com"] : ["rex"];
  for (const dir of [bin, dirname(bin)]) for (const name of names) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  return "rex";
}

const REX = rexPath();
const SHELL = "com.superlogical.terminal.shell";
// Windows has no `env` binary, and a Rex block has no env option, so the child id travels as a flag.
const REX_FLAG = "rex-agent-result";
const SCOUT_TOOLS = ["read", "grep", "find", "ls", "web_enable", "web_search", "fetch_content", "get_search_content", "source_check"];

export interface AgentDef {
  name: string;
  description: string;
  kind: "scout" | "worker";
  model?: string;
  thinking?: string;
  tools?: string[];
  prompt: string;
}

type Placement = "split" | "float" | "window";

interface Agent {
  name: string;
  id: string; // pi session id, also names the result file
  def: AgentDef;
  resultId?: string;
  host?: string;
  cwd?: string;
  model?: string;
  thinking?: string;
  placement: Placement;
  session?: string;
  block?: string;
  alive?: boolean;
  state?: string;
  asked?: string;
}

export function parseAgentFile(text: string, fallbackName: string): AgentDef {
  const { frontmatter: fm, body } = parseFrontmatter<Record<string, unknown>>(text);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const tools = Array.isArray(fm.tools) ? fm.tools : typeof fm.tools === "string" ? fm.tools.split(",") : [];
  const list = tools.map((t) => String(t).trim()).filter(Boolean);
  return {
    name: str(fm.name) ?? fallbackName,
    description: str(fm.description) ?? "",
    kind: fm.kind === "scout" ? "scout" : "worker",
    model: str(fm.model),
    thinking: str(fm.thinking),
    tools: list.length ? list : undefined,
    prompt: body.trim(),
  };
}

/** The command a child pane runs. Scouts get a read-only tool allowlist and no MCP tools. */
export function piCommand(a: Agent, task: string | undefined, extPath?: string): string[] {
  const intro = `You are ${a.name}, a ${a.def.kind} subagent started by a parent agent. Your final message is returned to the parent. If you cannot continue without a decision, call ask_parent.`;
  const args = ["pi", "--session-id", a.id, "--name", a.name, `--${REX_FLAG}`, a.resultId ?? a.id];
  if (a.model) args.push("--model", a.model);
  if (a.thinking) args.push("--thinking", a.thinking);
  args.push("--append-system-prompt", `${intro}\n\n${a.def.prompt}`.trim());
  const tools = a.def.tools ?? (a.def.kind === "scout" ? SCOUT_TOOLS : undefined);
  if (tools) args.push("--tools", [...tools, "ask_parent"].join(","));
  if (a.def.kind === "scout") args.push("--no-mcp");
  if (extPath) args.push("-e", extPath);
  if (task) args.push("--", task);
  return args;
}

const lastAssistantText = (messages: any[]) => {
  const m = [...messages].reverse().find((x) => x.role === "assistant");
  if (!m) return "";
  if (m.stopReason === "error") return `Error: ${m.errorMessage ?? "unknown"}`;
  return (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
};

type ModelUsage = { provider: string; model: string; usage: Usage };

/** Sum billed usage per model, counting the same entries as pi's session stats. */
export function sumUsage(entries: any[]): ModelUsage[] {
  const byModel = new Map<string, ModelUsage>();
  for (const e of entries) {
    const m = e.type === "message" ? e.message : undefined;
    let row: { provider: string; model: string; usage?: Usage } | undefined;
    if (m?.role === "assistant") row = { provider: m.provider, model: m.responseModel ?? m.model, usage: m.usage };
    else if (e.type === "usage") row = e;
    // No model is recorded for these; pi's /session groups them as "Tools/summaries" too.
    else if (m?.role === "toolResult") row = { provider: "Tools", model: "summaries", usage: m.usage };
    else if (e.type === "compaction" || e.type === "branch_summary") row = { provider: "Tools", model: "summaries", usage: e.usage };
    if (!row?.usage) continue;
    const key = `${row.provider}/${row.model}`;
    const sum = byModel.get(key);
    if (!sum) {
      byModel.set(key, { provider: row.provider, model: row.model, usage: structuredClone(row.usage) });
      continue;
    }
    const s = sum.usage, u = row.usage;
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) s[k] += u[k];
    for (const k of ["cacheWrite1h", "reasoning", "imageOutput"] as const) if (u[k] !== undefined) s[k] = (s[k] ?? 0) + u[k];
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) s.cost[k] += u.cost[k];
    s.cost.totalFromProvider = s.cost.totalFromProvider === true && u.cost.totalFromProvider === true;
  }
  return [...byModel.values()];
}

/** The handoff file: JSON from current children, plain text from older ones. */
export function parseHandoff(raw: string): { text: string; usage: ModelUsage[] } {
  try {
    const h = JSON.parse(raw);
    if (typeof h?.text === "string") {
      const usage = Array.isArray(h.usage) ? h.usage.filter((u: any) => typeof u?.provider === "string" && typeof u.model === "string" && typeof u.usage?.cost?.total === "number") : [];
      return { text: h.text, usage };
    }
  } catch {}
  return { text: raw, usage: [] };
}

export default function (pi: ExtensionAPI) {
  const agents = new Map<string, Agent>();
  const watchers = new Map<string, ChildProcess>();
  const pendingCleanup = new Map<string, Agent>();
  let ui: ExtensionContext["ui"] | undefined;

  const rex = async (host: string | undefined, args: string[]) => {
    const r = await pi.exec(REX, host ? ["-S", host, ...args] : args, { timeout: 30_000 });
    if (r.code !== 0) throw new Error(`rex ${args.slice(0, 2).join(" ")}: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  };
  const api = async (host: string | undefined, session: string, method: string, body: object) =>
    JSON.parse(await rex(host, ["api", "call", "-s", session, method, JSON.stringify({ session_id: session, ...body })]));

  const showStatus = () => {
    const live = [...agents.values()].filter((a) => a.alive);
    if (!live.length) return ui?.setWidget("rex-agents", undefined);
    ui?.setWidget("rex-agents", (_tui, theme) => {
      const heading = "Agents:";
      let end = heading.length;
      const links = live.map((agent) => {
        const label = stripVTControlCharacters(`${agent.name}:${agent.state ?? "?"}`).replace(/\p{Cc}/gu, " ");
        const start = end + 1;
        end = start + visibleWidth(label);
        return { agent, block: agent.block, label, start, end };
      });
      // Pi forwards clicks to the widget row, not to nested labels.
      return new MouseRegion({
        render: (width) => [truncateToWidth([heading, ...links.map(({ label }) => theme.fg("accent", label))].join(" "), width)],
        invalidate() {},
      }, (event) => {
        if (event.button !== "left") return;
        const link = links.find(({ start, end }) => event.x >= start && event.x < end);
        if (!link?.agent.alive || !link.block || link.agent.block !== link.block || !link.agent.session) return;
        if (event.type === "press") return { handled: true, render: false };
        if (event.type !== "click") return;
        const { agent, block } = link;
        void api(agent.host, agent.session!, "session.focus_block", { block_id: block }).catch(() => {
          ui?.notify(`Could not focus agent ${agent.name}.`, "warning");
        });
        return { handled: true };
      });
    });
  };

  // ---- child side: this pi was spawned by a parent ----
  pi.registerFlag(REX_FLAG, { type: "string", description: "Internal: result id for a pi-rex-agents subagent." });
  // pi.getFlag() only has CLI values after load, but process.argv is complete now.
  const flagAt = process.argv.indexOf(`--${REX_FLAG}`);
  const resultId = flagAt > 0 ? process.argv[flagAt + 1] : undefined;
  if (resultId) {
    const resultFile = join(getAgentDir(), "rex-agents", `${resultId}.md`);
    // The parent reads each handoff once, when the pane closes, so report all usage since this launch's marker.
    // The marker lives in the session, so it survives /reload.
    let text = "";
    const save = (ctx: ExtensionContext) => {
      const entries = ctx.sessionManager.getEntries() as any[];
      let start = entries.length;
      while (start > 0 && !(entries[start - 1].customType === "rex-agent-launch" && entries[start - 1].data === resultId)) start--;
      mkdirSync(dirname(resultFile), { recursive: true });
      writeFileSync(resultFile, JSON.stringify({ text, usage: sumUsage(entries.slice(start)) }));
    };
    pi.on("session_start", (event) => {
      if (event.reason === "startup") pi.appendEntry("rex-agent-launch", resultId);
    });
    pi.on("turn_end", (_event, ctx) => save(ctx));
    pi.on("agent_end", (event, ctx) => {
      text = lastAssistantText(event.messages);
      save(ctx);
    });
    pi.on("session_shutdown", (_event, ctx) => save(ctx));
    // Close the pane once settled, unless the user aborted or this agent still waits on its own subagents.
    pi.on("agent_settled", (event, ctx) => {
      if (!event.aborted && ![...agents.values()].some((a) => a.alive) && !ctx.hasPendingMessages()) ctx.shutdown();
    });
    pi.registerTool({
      name: "ask_parent",
      label: "Ask Parent",
      description: "Ask the parent agent one short question and wait for its answer. Use only when you cannot proceed without a decision.",
      promptSnippet: "Ask the parent agent a short question and wait for the answer",
      parameters: Type.Object({ question: Type.String({ description: "One short, self-contained question" }) }),
      async execute(_id, { question }, _signal, _onUpdate, ctx) {
        // The dialog makes pi report OSC 7501 blocked/question with this title; the parent watches for it.
        const title = `Question for parent: ${question.replace(/\s+/g, " ").slice(0, 600)}`;
        const answer = await ctx.ui.editor(title, "");
        const text = answer?.trim() ? `Parent answered: ${answer.trim()}` : "No answer. Use your best judgment.";
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  }

  // ---- parent side ----
  const loadDefs = (ctx: ExtensionContext) => {
    const dirs = [join(HERE, "agents"), join(getAgentDir(), "agents")];
    if (ctx.isProjectTrusted()) dirs.push(join(ctx.cwd, CONFIG_DIR_NAME, "agents"));
    const defs = new Map<string, AgentDef>();
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
        try {
          const def = parseAgentFile(readFileSync(join(dir, f), "utf8"), f.slice(0, -3));
          defs.set(def.name, def);
        } catch {}
      }
    }
    return defs;
  };

  const remoteResult = async (a: Agent, remove = false) => {
    const id = a.resultId ?? a.id;
    if (!/^[\da-f-]{36}$/i.test(id)) throw new Error("Invalid result ID");
    const file = `"$HOME/.pi/agent/rex-agents/${id}.md"`;
    const script = remove
      ? `rm -f ${file} && printf '<<>>'`
      : `[ ! -f ${file} ] && printf '<<>>' || { data=$(base64 < ${file}) && printf '<<%s>>' "$data"; }`;
    const { block_id } = await api(a.host, a.session!, "session.new_block", {
      flavor: SHELL,
      options: { shell: "none", command: ["sh", "-c", script], exit: { on_completion: false } },
    });
    try {
      await rex(a.host, ["wait", "-s", a.session!, block_id, "--for", "20s"]);
      const out = await rex(a.host, ["capture", "-s", a.session!, "-b", block_id, "--unwrap"]);
      const b64 = out.replace(/\s/g, "").match(/<<([A-Za-z0-9+/=]*)>>/)?.[1];
      if (b64 === undefined) throw new Error("Could not confirm remote result operation");
      return Buffer.from(b64, "base64").toString("utf8");
    } finally {
      await rex(a.host, ["block", "close", "-s", a.session!, block_id]).catch(() => {});
    }
  };

  const localResult = (a: Agent) => join(getAgentDir(), "rex-agents", `${a.resultId ?? a.id}.md`);
  const readResult = async (a: Agent) => {
    if (a.host) return remoteResult(a);
    const file = localResult(a);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };

  const cleanupResults = async (_event: unknown, ctx: ExtensionContext) => {
    if (!pendingCleanup.size) return;
    // sendMessage can queue a reply. Wait for a turn boundary with the reply in the session log.
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom_message" || entry.customType !== "rex-agent" || typeof entry.details !== "string") continue;
      const a = pendingCleanup.get(entry.details);
      if (!a) continue;
      pendingCleanup.delete(entry.details);
      try {
        if (a.host) await remoteResult(a, true);
        else rmSync(localResult(a), { force: true });
      } catch {
        ui?.notify(`Could not remove the saved result for ${a.name}.`, "warning");
      }
    }
  };
  pi.on("turn_end", cleanupResults);
  pi.on("agent_settled", cleanupResults);

  const tell = (content: string, resultId?: string) =>
    pi.sendMessage({ customType: "rex-agent", content, display: true, details: resultId }, { triggerTurn: true, deliverAs: "steer" });

  const onClosed = async (a: Agent) => {
    a.alive = false;
    a.state = "closed";
    showStatus();
    const closed = { ...a };
    let cleanupId: string | undefined;
    const result = await readResult(closed).then((raw) => {
      const { text, usage } = parseHandoff(raw);
      // Older pi has no appendUsage; still deliver the result.
      for (const u of usage) pi.appendUsage?.({ kind: "subagent", ...u, note: closed.name });
      // A resumed agent uses a new handoff file. Keep old or partially delivered replies.
      if (closed.resultId && text.length <= 50_000) {
        cleanupId = closed.resultId;
        pendingCleanup.set(cleanupId, closed);
      }
      return text;
    }, (e) => `(could not read result: ${e.message})`);
    tell(`Agent ${a.name} settled and closed its pane. Result:\n\n${result.slice(0, 50_000) || "(no result)"}`, cleanupId);
  };

  const onEvent = (line: string) => {
    let ev: any;
    try {
      ev = JSON.parse(line).payload?.event;
    } catch {
      return;
    }
    const blockId = ev?.payload?.block_id;
    const a = [...agents.values()].find((x) => x.block === blockId && x.alive);
    if (!a) return;
    if (ev.type === "block_closed") return void onClosed(a);
    if (ev.type !== "block_event" || ev.payload.name !== "program_status_changed") return;
    const { id, record } = ev.payload.payload ?? {};
    if (id !== "" || !record?.state) return;
    a.state = record.state;
    showStatus();
    if (record.state !== "blocked") return void (a.asked = undefined);
    const msg = record.msg ?? "";
    if (a.asked === msg) return;
    a.asked = msg;
    tell(`Agent ${a.name} is waiting for input (${record.kind ?? "question"}): ${msg}\nReply with agent_send; the text is typed into its prompt and submitted.`);
  };

  const watch = (host: string | undefined, session: string) => {
    const key = `${host ?? ""}|${session}`;
    if (watchers.has(key)) return;
    const p = spawn(REX, [...(host ? ["-S", host] : []), "events", "-s", session, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
    watchers.set(key, p);
    p.on("exit", () => watchers.delete(key));
    createInterface({ input: p.stdout! }).on("line", onEvent);
  };

  const agentsSession = async (host: string | undefined) => {
    const { sessions } = JSON.parse(await rex(host, ["ls", "--json"]));
    const found = sessions.find((s: any) => s.label === "pi-agents");
    if (found) return found.session_id as string;
    return JSON.parse(await rex(host, ["api", "call", "session.create", '{"label":"pi-agents"}'])).session_id as string;
  };

  const place = async (a: Agent, session: string, command: string[], local: boolean) => {
    const layout = { block: { flavor: SHELL, label: a.name, options: { command, cwd: a.cwd, interactive: true } } };
    if (a.placement === "float") {
      let window_id: string | undefined;
      const block_id = local ? process.env.REX_BLOCK : undefined;
      if (block_id) {
        const { block } = await api(a.host, session, "session.describe_block", { block_id });
        window_id = block.window_id;
        if (!window_id) throw new Error("The parent Rex pane is not in a tab.");
      }
      const k = [...agents.values()].filter((x) => x.alive && x.placement === "float").length % 5;
      return api(a.host, session, "session.new_layer", { window_id, bounds: [0.05 + 0.04 * k, 0.05 + 0.04 * k, 0.6, 0.7], layout, focus: false });
    }
    // First split goes right of the parent; later ones stack below the newest live sibling.
    const sibling = [...agents.values()].reverse().find((x) => x !== a && x.alive && x.placement === "split" && x.host === a.host && x.session === session);
    const anchor = sibling?.block ?? (local ? process.env.REX_BLOCK : undefined);
    if (a.placement === "split" && anchor) {
      const direction = sibling ? "vertical" : "horizontal";
      const r = await api(a.host, session, "session.new_split", { anchor_id: anchor, direction, side: "after", layout, focus: false }).catch(() => undefined);
      if (r) return r;
    }
    return api(a.host, session, "session.new_window", { window_label: a.name, layout, focus: false });
  };

  // Rex sets REX_BLOCK but no longer REX_SESSION, so ask it which session our pane is in.
  let ownSession: Promise<string | undefined> | undefined;
  const own = () =>
    process.env.REX_BLOCK
      ? (ownSession ??= rex(undefined, ["whoami", "--json"]).then((s) => JSON.parse(s).session_id ?? undefined).catch(() => undefined))
      : Promise.resolve(undefined);

  const launch = async (a: Agent, task: string | undefined) => {
    const here = a.host ? undefined : await own();
    const session = here ?? (await agentsSession(a.host));
    watch(a.host, session);
    a.session = session;
    a.resultId = randomUUID();
    const r = await place(a, session, piCommand(a, task, a.host ? undefined : join(HERE, "index.ts")), here !== undefined);
    Object.assign(a, { block: r.block_ids[0], alive: true, state: "starting", asked: undefined });
    agents.set(a.name, a);
    const { alive, state, asked, ...saved } = a;
    pi.appendEntry("rex-agent", saved);
    showStatus();
    if (a.placement !== "float") return a.placement;
    try {
      await api(a.host, session, "session.set_layer_state", { layer_id: r.layer_id, state: "minimized" });
      return "minimized float";
    } catch {
      return "float (could not minimize)";
    }
  };

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.ui;
    for (const e of ctx.sessionManager.getEntries() as any[]) {
      if (e.type !== "custom" || e.customType !== "rex-agent") continue;
      const a: Agent = { ...e.data, alive: false };
      agents.set(a.name, a);
      // A pane that still exists is still alive (for example after /reload).
      rex(a.host, ["block", "inspect", "-s", a.session!, a.block!, "--json"]).then(
        () => {
          Object.assign(a, { alive: true, state: "unknown" });
          watch(a.host, a.session!);
          showStatus();
        },
        () => {},
      );
    }
  });
  pi.on("session_shutdown", () => {
    for (const p of watchers.values()) p.kill();
    watchers.clear();
  });

  pi.registerTool({
    name: "agent_spawn",
    label: "Spawn Agent",
    description:
      "Start a named subagent in a separate interactive terminal. Returns at once. The agent's final result arrives later as a message; questions it asks arrive the same way. Scouts are read-only (files and web). Workers can use every tool and spawn scouts.",
    promptSnippet: "Spawn a named scout (read-only) or worker subagent in a separate interactive terminal",
    promptGuidelines: [
      "Use agent_spawn to delegate independent work. Results and questions from agents arrive automatically; do not poll with agent_list.",
      "Refer to subagents by name. Use agent_send to answer an agent's question or to send a follow-up; it resumes a settled agent.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Self-contained task. The agent does not see this conversation." }),
      agent: Type.Optional(Type.String({ description: "Agent definition name, such as scout or worker. Default: worker" })),
      name: Type.Optional(Type.String({ description: "Unique short name. Default: first unused name like scout-1" })),
      placement: Type.Optional(StringEnum(["split", "float", "window"] as const, { description: "Terminal layout. Floats start minimized. Default: float in the current session, otherwise window." })),
      host: Type.Optional(Type.String({ description: "Host label for running on another machine" })),
      model: Type.Optional(Type.String({ description: "provider/model override" })),
      cwd: Type.Optional(Type.String({ description: "Working directory. Default: this one (home on other hosts)" })),
    }),
    async execute(_id, p, _signal, _onUpdate, ctx) {
      const defs = loadDefs(ctx);
      const def = defs.get(p.agent ?? "worker");
      if (!def) throw new Error(`Unknown agent "${p.agent}". Available: ${[...defs.keys()].join(", ")}`);
      let name = p.name;
      if (name === undefined) {
        let n = 1;
        while (agents.has(`${def.name}-${n}`)) n++;
        name = `${def.name}-${n}`;
      }
      if (agents.has(name)) throw new Error(`Name "${name}" is taken`);
      const inherit = !p.model && !def.model && ctx.model;
      const a: Agent = {
        name,
        id: randomUUID(),
        def,
        host: p.host,
        cwd: p.cwd ?? (p.host ? undefined : ctx.cwd),
        model: p.model ?? def.model ?? (inherit ? `${ctx.model!.provider}/${ctx.model!.id}` : undefined),
        thinking: def.thinking ?? (inherit ? pi.getThinkingLevel() : undefined),
        placement: (p.placement as Placement | undefined) ?? (!p.host && process.env.REX_BLOCK ? "float" : "window"),
      };
      agents.set(name, a);
      let placement: string;
      try {
        placement = await launch(a, p.task);
      } catch (error) {
        agents.delete(name);
        throw error;
      }
      const where = `${placement}${a.host ? ` on ${a.host}` : ""}`;
      return { content: [{ type: "text", text: `Spawned ${name} (${def.name}, ${def.kind}) in a ${where}.` }], details: { name } };
    },
  });

  pi.registerTool({
    name: "agent_send",
    label: "Message Agent",
    description: "Send text to a named subagent: an answer to its question, or a follow-up. A running agent gets it typed into its pane; a settled agent is resumed with it.",
    parameters: Type.Object({ name: Type.String(), message: Type.String() }),
    async execute(_id, { name, message }) {
      const a = agents.get(name);
      if (!a) throw new Error(`No agent "${name}". Known: ${[...agents.keys()].join(", ") || "none"}`);
      if (!a.block) throw new Error(`Agent "${name}" is still starting.`);
      if (a.alive) {
        try {
          await rex(a.host, ["send", "-s", a.session!, "-b", a.block!, "--", message]);
          await rex(a.host, ["send-key", "-s", a.session!, "-b", a.block!, "enter"]);
          a.asked = undefined;
          return { content: [{ type: "text", text: `Sent to ${name}.` }], details: {} };
        } catch {
          a.alive = false;
        }
      }
      await launch(a, message);
      return { content: [{ type: "text", text: `Resumed ${name} with the message.` }], details: {} };
    },
  });

  pi.registerTool({
    name: "agent_list",
    label: "List Agents",
    description: "List subagents started from this session, and the agent definitions available to agent_spawn.",
    parameters: Type.Object({}),
    async execute(_id, _p, _signal, _onUpdate, ctx) {
      const rows = [...agents.values()].map(
        (a) => `- ${a.name}: ${a.def.name} (${a.def.kind}) ${a.alive ? a.state : "settled"}${a.host ? ` on ${a.host}` : ""}`,
      );
      const defs = [...loadDefs(ctx).values()].map((d) => `- ${d.name} (${d.kind}${d.model ? `, ${d.model}` : ""}): ${d.description}`);
      return { content: [{ type: "text", text: `Agents:\n${rows.join("\n") || "none"}\n\nDefinitions:\n${defs.join("\n")}` }], details: {} };
    },
  });
}
