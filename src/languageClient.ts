import {accepts,Capabilities} from "./nativeReport";
import { analysis } from "./symbolIndex";
import * as vscode from "vscode";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

export type EditorRequest = <T>(params: object) => Promise<T>;

export function bundled(context: Pick<vscode.ExtensionContext,"extensionPath"|"subscriptions">): EditorRequest {
  let worker: Worker | undefined;
  let disposed = false;
  const buffers = new Map<string, object>();
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let next = 0;
  function spawn() {
    const instance = new Worker(path.join(context.extensionPath, "dist/editorWorker.js"), {
      workerData: path.join(context.extensionPath, "vendor/dropkick_wasm.wasm"),
    });
    worker = instance;
    buffers.forEach((request) => instance.postMessage({ id: -1, request }));

    instance.on("message", ({ id, result, error }) => {
      if (worker !== instance) return;
      const call = pending.get(id);
      pending.delete(id);
      if (error) call?.reject(new Error(error));
      else call?.resolve(result);
      if (!pending.size) worker.unref();
    });
    const stop = (error: Error) => {
      if (worker !== instance) return;
      worker = undefined;
      pending.forEach((p) => p.reject(error));
      pending.clear();
    };
    worker.on("error", stop);
    worker.on("exit", () => stop(new Error("Editor worker stopped")));
    worker.unref();
    return instance;
  }
  context.subscriptions.push({
    dispose: () => {
      disposed = true;
      buffers.clear();
      void worker?.terminate();
    },
  });
  return <T>(request: object) =>
    new Promise<T>((resolve, reject) => {
      if (disposed) return reject(new Error("Editor worker disposed"));
      const active = worker ?? spawn();
      const update = request as { op?: string; file?: string };

      const id = next++;
      active.ref();
      pending.set(id, {
        resolve: (value) => {
          if (update.file && update.op === "update") buffers.set(update.file, request);
          if (update.file && update.op === "remove") buffers.delete(update.file);
          resolve(value as T);
        },
        reject,
      });
      try {
        active.postMessage({ id, request });
      } catch (error) {
        pending.delete(id);
        if (!pending.size) active.unref();
        reject(error);
      }
    });
}

async function native(
  command: string,
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<EditorRequest> {
  const { LanguageClient, TransportKind } = await import("vscode-languageclient/node");
  // VS Code supplies the same ordered project snapshots and assembly addresses to
  // both engines. An empty selector avoids registering duplicate LSP providers.
  const client = new LanguageClient(
    "dropkick",
    "Dropkick Language Server",
    { command, transport: TransportKind.stdio },
    { documentSelector: [], outputChannel: output },
  );
  context.subscriptions.push(client);
  await client.start();
  try {
    const capabilities=await client.sendRequest("dropkick/analysis",{op:"capabilities"});
    if(!accepts(capabilities as Capabilities))throw Error("Native server lacks required analysis capabilities");
    const version = await client.sendRequest("dropkick/analysis", { op: "version" });
    if (version !== analysis().analysis({ op: "version" }))
      throw Error("Native server version mismatch. Rebuild dropkick-lsp alongside the extension.");
  } catch (error) {
    await client.stop();
    throw error;
  }
  return <T>(params: object) => client.sendRequest<T>("dropkick/analysis", params);
}

export function editorClient(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  connected: () => void,
): EditorRequest {
  const server = vscode.workspace.getConfiguration("dropkick").get<string>("languageServer.path", "").trim();
  if (!server || !vscode.workspace.isTrusted) return bundled(context);
  const ready = native(server, context, output)
    .then((request) => {
      connected();
      return request;
    })
    .catch((error) => {
      output.appendLine("Language server unavailable. Using bundled analysis. " + String(error));
      return bundled(context);
    });
  return async <T>(params: object) => (await ready)<T>(params);
}
