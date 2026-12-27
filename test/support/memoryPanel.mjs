import { fake } from "../../dist/test-lib/host.mjs";

export function memoryPanel(t) {
  const receive = new fake.EventEmitter();
  const visibility = new fake.EventEmitter();
  const dispose = new fake.EventEmitter();
  const messages = [];
  const panel = {
    visible: true,
    onDidChangeViewState: visibility.event,
    onDidDispose: dispose.event,
    webview: {
      onDidReceiveMessage: receive.event,
      async postMessage(value) { messages.push(value); return true; },
    },
  };
  const old = fake.window.createWebviewPanel;
  fake.window.createWebviewPanel = () => panel;
  t.after(() => {
    dispose.fire();
    fake.window.createWebviewPanel = old;
  });
  return {
    panel, messages,
    message: data => receive.fire(data),
    send: memory => receive.fire({ memory }),
    visible(value) { panel.visible = value; visibility.fire(); },
    close: () => dispose.fire(),
  };
}
