import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { activate, fake } from "../../dist/test-lib/host.mjs";
import { extensionContext, ROOT, waitFor } from "./project.mjs";

/** Plays the part of VS Code in a debug session: it answers `initialized` with the breakpoints. */
export function startSession(t, breakpoints = {}) {
  activate(extensionContext());
  const adapter = fake.state.providers.debugAdapter.createDebugAdapterDescriptor({id:"test-vice"}).implementation;
  const events = [];
  const answers = new Map();
  const unexpected = [];
  let seq = 1;

  const request = (command, args = {}) =>
    new Promise((resolve) => {
      answers.set(seq, resolve);
      adapter.handleMessage({ seq: seq++, type: "request", command, arguments: args });
    });
  const session = {
    adapter,
    events,
    request,
    breakpoints: {},
    initializedCount: 0,
    /** The next event of this kind that was not returned before. */
    async event(name) {
      const event = await waitFor(`event "${name}"`, () => events.find((e) => e.event === name));
      events.splice(events.indexOf(event), 1);
      return event.body ?? {};
    },
    async top() {
      const { body } = await request("stackTrace", { threadId: 1 });
      const { line, source, name, instructionPointerReference } = body.stackFrames[0];
      return { line, file: source && path.basename(source.path), name, instructionPointerReference };
    },
    setBreakpoints: async (file, lines) =>
      (
        await request("setBreakpoints", {
          source: { path: file },
          breakpoints: lines.map((line) => ({ line })),
        })
      ).body.breakpoints,
    async start(command, config) {
      await request("initialize");
      const answer = await request(command, config);
      if (answer.success) await configured;
      return answer;
    },
  };

  // Like VS Code, react to `initialized` at once, whatever else is going on
  let reportConfigured;
  const configured = new Promise((resolve) => (reportConfigured = resolve));
  const configure = async () => {
    for (const [file, lines] of Object.entries(breakpoints)) {
      session.breakpoints[file] = await session.setBreakpoints(file, lines);
    }
    await request("configurationDone");
    reportConfigured();
  };

  adapter.onDidSendMessage((message) => {
    if (message.type === "response") {
      const answer = answers.get(message.request_seq) ?? (() => unexpected.push(message));
      answers.delete(message.request_seq);
      answer(message);
    } else if (message.event === "initialized") {
      session.initializedCount += 1;
      void configure();
    } else {
      events.push(message);
    }
  });
  t.after(async () => {
    await request("disconnect");
    adapter.dispose();
    assert.deepEqual(unexpected, [], "every request gets one response");
  });
  return session;
}

/** Settings that make the extension start the scripted VICE. */
export function fakeVice(project, trace, args = []) {
  const logFile = project.file("vice.log");
  fs.writeFileSync(logFile, "");
  return {
    settings: {
      preferWasmBuild: true,
      "vice.path": process.execPath,
      "vice.args": [path.join(ROOT, "test/support/fake-vice.mjs"), "--trace", trace, "--log", logFile, ...args],
    },
    /** What VICE was asked to do, in order */
    log: () =>
      fs
        .readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

export function isAlive(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
