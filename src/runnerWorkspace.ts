// Host bindings for the standalone runner. Project configuration and Studio presets are data only.
export const window = {};
export const workspace = {
  textDocuments: [],
  getWorkspaceFolder: () => ({ uri: { fsPath: process.cwd() } }),
  workspaceFolders: [{ uri: { fsPath: process.cwd() } }],
  getConfiguration: () => ({
    get: (key: string, fallback: unknown) =>
      key === "preset"
        ? (process.env.DROPKICK_PRESET ?? "")
        : key === "buildTarget"
          ? (process.env.DROPKICK_TARGET ?? "")
          : key === "profile"
            ? (process.env.DROPKICK_PROFILE ?? "")
            : fallback,
  }),
};
