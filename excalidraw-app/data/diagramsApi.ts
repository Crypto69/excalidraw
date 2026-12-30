/** Client of `diagrams-server` (see its `server.mjs` for the endpoints) */

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type { AppState, BinaryFileData } from "@excalidraw/excalidraw/types";

export type DiagramMeta = {
  id: string;
  name: string;
  /** incremented by the server with each save */
  version: number;
  createdAt: number;
  updatedAt: number;
};

export type DiagramScene = {
  elements: readonly ExcalidrawElement[];
  appState: Partial<AppState>;
};

export type Diagram = DiagramMeta & {
  scene: DiagramScene;
  /** images the server has */
  fileIds: FileId[];
};

export class DiagramsApiError extends Error {
  constructor(
    message: string,
    /** `null` if the server couldn't be reached */
    public status: number | null,
  ) {
    super(message);
  }
}

const READ_TIMEOUT = 8000;
const WRITE_TIMEOUT = 60000;

const request = async <T>(
  method: "GET" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> => {
  let response: Response;
  let data = null;
  try {
    response = await fetch(`/api/diagrams${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(
        method === "GET" ? READ_TIMEOUT : WRITE_TIMEOUT,
      ),
    });
    const text = await response.text();
    // not JSON if it's not our server that answers (a proxy, a static host)
    data = text ? JSON.parse(text) : null;
  } catch (error: any) {
    console.warn(error);
    throw new DiagramsApiError("Can't reach the diagrams server.", null);
  }
  if (!response.ok) {
    throw new DiagramsApiError(
      data?.error || `The diagrams server failed (${response.status}).`,
      response.status,
    );
  }
  return data;
};

export const diagramsApi = {
  list: () => request<DiagramMeta[]>("GET", ""),

  get: (id: string) => request<Diagram>("GET", `/${id}`),

  /** resolves to `null` if the diagram isn't newer than the version */
  getIfNewer: (id: string, version: number) =>
    request<Diagram | null>("GET", `/${id}?newerThan=${version}`),

  /**
   * Saves the diagram if the server still has `baseVersion` of it (0: none),
   * and fails with status 409 otherwise.
   */
  save: (
    id: string,
    data: { name: string; scene: DiagramScene; baseVersion: number },
  ) => request<DiagramMeta>("PUT", `/${id}`, data),

  rename: (id: string, name: string) =>
    request<DiagramMeta>("PATCH", `/${id}`, { name }),

  delete: (id: string) => request<null>("DELETE", `/${id}`),

  getFile: (id: string, fileId: FileId) =>
    request<BinaryFileData>(
      "GET",
      `/${id}/files/${encodeURIComponent(fileId)}`,
    ),

  saveFile: (id: string, file: BinaryFileData) =>
    request<null>("PUT", `/${id}/files/${encodeURIComponent(file.id)}`, file),
};
