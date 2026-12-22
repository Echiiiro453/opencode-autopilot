import { decodeSessionExport, parseSessionExport, SESSION_EXPORT_MAX_BYTES, SESSION_EXPORT_SIZE_ERROR } from "../shared/session-export";

// Reading/parsing a large export must not block the panel's main thread.
self.onmessage = async (event: MessageEvent<File>) => {
  try {
    const file = event.data;
    if (file.size > SESSION_EXPORT_MAX_BYTES) throw new Error(SESSION_EXPORT_SIZE_ERROR);
    const json = decodeSessionExport(new Uint8Array(await file.arrayBuffer()));
    const parsed = parseSessionExport(json);
    self.postMessage({ json, parsed });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Não foi possível ler a exportação." });
  }
};
