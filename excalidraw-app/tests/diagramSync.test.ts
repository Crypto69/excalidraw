import { getDefaultAppState } from "@excalidraw/excalidraw/appState";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { newElementWith } from "@excalidraw/element";
import { vi } from "vitest";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { appJotaiStore } from "../app-jotai";
import { diagramStatusAtom, DiagramSync } from "../data/DiagramSync";
import { DiagramsApiError, diagramsApi } from "../data/diagramsApi";

import type { Diagram } from "../data/diagramsApi";

/** what `diagrams-server` does */
const server = new Map<string, Diagram>();
let isServerDown = false;

const fail = (status: number | null) => {
  throw new DiagramsApiError("failed", status);
};

vi.spyOn(diagramsApi, "get").mockImplementation(async (id) => {
  return isServerDown ? fail(null) : server.get(id) ?? fail(404);
});
vi.spyOn(diagramsApi, "save").mockImplementation(
  async (id, { name, scene, baseVersion }) => {
    const current = server.get(id);
    if (isServerDown) {
      fail(null);
    }
    if (!current && baseVersion) {
      fail(404);
    }
    if (current && current.version !== baseVersion) {
      fail(409);
    }
    const saved = {
      id,
      name: current?.name ?? name,
      version: baseVersion + 1,
      createdAt: 0,
      updatedAt: 0,
      scene,
      fileIds: [],
    };
    server.set(id, saved);
    return saved;
  },
);

const createEditor = () => {
  let elements: readonly ExcalidrawElement[] = [];
  let appState = { ...getDefaultAppState(), isLoading: false };
  return {
    isDestroyed: false,
    getSceneElementsIncludingDeleted: () => elements,
    getSceneElements: () => elements.filter((element) => !element.isDeleted),
    getAppState: () => appState,
    getFiles: () => ({}),
    setToast: () => {},
    setViewport: () => {},
    resetScene: () => {
      elements = [];
    },
    updateScene: (scene: any) => {
      elements = scene.elements ?? elements;
      appState = { ...appState, ...scene.appState };
    },
  };
};

const rectangle = (id: string) => API.createElement({ type: "rectangle", id });
const savedIds = (id: string) =>
  server.get(id)!.scene.elements.map((element) => element.id);

describe("DiagramSync", () => {
  let editor: ReturnType<typeof createEditor>;
  let sync: DiagramSync;

  beforeEach(async () => {
    server.clear();
    isServerDown = false;
    localStorage.clear();
    sessionStorage.clear();
    editor = createEditor();
    sync = new DiagramSync();
    sync.start(editor as any, () => false, null);
  });

  /** a saved diagram with element "a" */
  const createDiagram = async () => {
    editor.updateScene({ elements: [rectangle("a")] });
    expect(await sync.flush()).toBe(true);
    return sync.diagram!.id;
  };

  it("creates a diagram once there's something on the canvas", async () => {
    expect(await sync.flush()).toBe(true);
    expect(server.size).toBe(0);

    const id = await createDiagram();
    expect(savedIds(id)).toEqual(["a"]);
  });

  it("switches between diagrams without mixing them up", async () => {
    const first = await createDiagram();
    await sync.createNew();
    expect(editor.getSceneElements()).toEqual([]);

    editor.updateScene({ elements: [rectangle("b")] });
    await sync.open(first);
    expect(editor.getSceneElements().map(({ id }) => id)).toEqual(["a"]);
    expect(await sync.flush()).toBe(true);

    expect(server.size).toBe(2);
    expect(savedIds(first)).toEqual(["a"]);
    expect(server.get(first)!.version).toBe(1);
  });

  it("saves a scene that replaces the open one as another diagram", async () => {
    const first = await createDiagram();
    editor.updateScene({ elements: [rectangle("b")] });
    await sync.flush();

    expect(sync.diagram!.id).not.toBe(first);
    expect(savedIds(first)).toEqual(["a"]);
    expect(savedIds(sync.diagram!.id)).toEqual(["b"]);
  });

  it("stays in the diagram when everything is deleted and redrawn", async () => {
    const first = await createDiagram();
    editor.updateScene({
      elements: [
        ...editor
          .getSceneElements()
          .map((element) => newElementWith(element, { isDeleted: true })),
        rectangle("b"),
      ],
    });
    await sync.flush();
    expect(sync.diagram!.id).toBe(first);
    expect(savedIds(first)).toEqual(["b"]);
  });

  it("doesn't leave a diagram that can't be saved", async () => {
    const first = await createDiagram();
    editor.updateScene({
      elements: [...editor.getSceneElements(), rectangle("b")],
    });
    isServerDown = true;
    await expect(sync.createNew()).rejects.toThrow();
    expect(editor.getSceneElements().length).toBe(2);
    expect(appJotaiStore.get(diagramStatusAtom)).toBe("failed");

    isServerDown = false;
    await sync.createNew();
    expect(savedIds(first)).toEqual(["a", "b"]);
  });

  it("keeps both versions of a diagram changed elsewhere", async () => {
    const first = await createDiagram();
    const theirs = server.get(first)!;
    server.set(first, {
      ...theirs,
      version: 2,
      scene: {
        ...theirs.scene,
        elements: [...theirs.scene.elements, rectangle("theirs")],
      },
    });
    editor.updateScene({
      elements: [...editor.getSceneElements(), rectangle("mine")],
    });
    expect(await sync.flush()).toBe(false);
    expect(appJotaiStore.get(diagramStatusAtom)).toBe("conflict");
    expect(savedIds(first)).toEqual(["a", "theirs"]);

    await sync.resolveConflictWithCopy();
    expect(savedIds(first)).toEqual(["a", "theirs"]);
    expect(savedIds(sync.diagram!.id)).toEqual(["a", "mine"]);
  });

  it("isn't in conflict with its own changes", async () => {
    const first = await createDiagram();
    // saved, but the response got lost
    editor.updateScene({
      elements: [...editor.getSceneElements(), rectangle("b")],
    });
    server.set(first, {
      ...server.get(first)!,
      version: 2,
      scene: { elements: editor.getSceneElements(), appState: {} },
    });
    expect(await sync.flush()).toBe(true);
    expect(server.get(first)!.version).toBe(3);
  });

  it("saves a diagram again that's gone from the server", async () => {
    const first = await createDiagram();
    server.clear();
    editor.updateScene({
      elements: [...editor.getSceneElements(), rectangle("b")],
    });
    expect(await sync.flush()).toBe(true);
    expect(savedIds(first)).toEqual(["a", "b"]);
  });
});
