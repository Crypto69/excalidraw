/**
 * Saves the canvas as a diagram on the server, and switches between diagrams.
 *
 * - Everything drawn is saved: a canvas becomes a diagram once there's
 *   something on it.
 * - A scene that replaces the whole canvas (a loaded file, a shared link)
 *   becomes a diagram of its own, instead of overwriting the open one.
 * - The open diagram is left only once it's saved.
 * - A diagram that was changed elsewhere isn't overwritten: the user decides.
 *
 * localStorage remains the first place that changes are saved to (see
 * `LocalData`), so that they survive the server being unreachable.
 */

import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import {
  clearAppStateForDatabase,
  clearAppStateForLocalStorage,
  getDefaultAppState,
} from "@excalidraw/excalidraw/appState";
import {
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw/data/restore";
import {
  getNonDeletedElements,
  getVisibleElements,
  hashString,
  isInitializedImageElement,
} from "@excalidraw/element";
import { nanoid } from "nanoid";

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import { appJotaiStore, atom } from "../app-jotai";

import { DiagramsApiError, diagramsApi } from "./diagramsApi";
import { FileStatusStore } from "./fileStatusStore";
import { LocalData } from "./LocalData";
import {
  readLocalDiagram,
  readTabDiagram,
  TAB_ID,
  writeLocalDiagram,
  writeTabDiagram,
} from "./localDiagram";

import type { Diagram, DiagramScene } from "./diagramsApi";
import type { LocalDiagram } from "./localDiagram";

const SAVE_INTERVAL = 1500;
const RETRY_INTERVAL = 10000;

export type OpenDiagram = {
  id: string;
  name: string;
  /** last version known to be on the server (0: not saved yet) */
  version: number;
};

export type DiagramStatus =
  | "saved"
  | "saving"
  /** couldn't be saved, will be retried */
  | "failed"
  /** changed elsewhere, waits for the user */
  | "conflict";

export type LoadedDiagram = {
  scene: { elements: readonly ExcalidrawElement[]; appState: any };
  diagram: OpenDiagram | null;
  /** what the server has of it (`null`: unknown) */
  remote: Diagram | null;
  isUnsaved: boolean;
  isConflict?: boolean;
  /** the scene isn't the one in localStorage, which the viewport is of */
  scrollToContent?: boolean;
};

export const openDiagramAtom = atom<OpenDiagram | null>(null);
export const diagramStatusAtom = atom<DiagramStatus>("saved");

const hashScene = (
  elements: readonly ExcalidrawElement[],
  appState: Partial<AppState>,
) => {
  const nonDeleted = getNonDeletedElements(elements);
  return [
    nonDeleted.length,
    // (`hashElementsVersion` doesn't tell apart elements that weren't modified
    // since they were created: their `versionNonce` is 0)
    hashString(
      nonDeleted
        .map(({ id, version, versionNonce }) =>
          [id, version, versionNonce].join(":"),
        )
        .join(),
    ),
    appState.viewBackgroundColor,
    appState.gridModeEnabled,
    appState.gridSize,
    appState.gridStep,
  ].join();
};

/** whether the elements contain all changes made to the other ones */
export const includesChangesOf = (
  elements: readonly ExcalidrawElement[],
  others: readonly ExcalidrawElement[],
) => {
  const elementsMap = new Map(elements.map((element) => [element.id, element]));
  return others.every((other) => {
    const element = elementsMap.get(other.id);
    return (
      element &&
      (element.version > other.version ||
        (element.version === other.version &&
          element.versionNonce === other.versionNonce))
    );
  });
};

const getNewDiagramName = (appState: AppState) =>
  // of the file that was loaded
  appState.fileHandle?.name.replace(/(\.excalidraw)?\.\w+$/, "") ||
  `Untitled ${new Date().toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  })}`;

export class DiagramSync {
  private editor: ExcalidrawImperativeAPI | null = null;
  private isCollaborating: () => boolean = () => false;

  /** hash of the scene that the server has, `null` if it has none */
  private savedHash: string | null = null;
  /** of the scene that the server has */
  private savedElementIds: ReadonlySet<string> = new Set();
  private savedFileIds = new Set<FileId>();
  /** the scene that's being loaded is what the server has */
  private isSavedSceneLoading = false;

  private timer: number | null = null;
  private saving: Promise<boolean> | null = null;
  private isDeleting = false;
  /** the scene in localStorage is still the one before the last switch */
  private isLocalSceneStale = false;

  // ---------------------------------------------------------------------------
  // state
  // ---------------------------------------------------------------------------

  get diagram() {
    return appJotaiStore.get(openDiagramAtom);
  }

  private setDiagram(diagram: OpenDiagram | null) {
    appJotaiStore.set(openDiagramAtom, diagram);
    writeTabDiagram(diagram?.id ?? null);
  }

  private get status() {
    return appJotaiStore.get(diagramStatusAtom);
  }

  private setStatus(status: DiagramStatus) {
    appJotaiStore.set(diagramStatusAtom, status);
  }

  private setSaved(
    remote: Pick<Diagram, "fileIds"> & {
      elements: readonly ExcalidrawElement[];
    },
  ) {
    this.savedElementIds = new Set(remote.elements.map(({ id }) => id));
    this.savedFileIds = new Set(remote.fileIds);
  }

  /** what's on the canvas and not on the server, `null` if there's nothing */
  private getUnsaved() {
    const { editor, diagram } = this;
    if (
      !editor ||
      editor.isDestroyed ||
      this.isSavedSceneLoading ||
      this.isDeleting ||
      this.isCollaborating()
    ) {
      return null;
    }
    const elements = editor.getSceneElementsIncludingDeleted();
    const appState = editor.getAppState();
    if (
      appState.isLoading ||
      (!diagram && !getVisibleElements(elements).length)
    ) {
      return null;
    }
    const hash = hashScene(elements, appState);
    const files = this.getUnsavedFiles(elements);
    return hash === this.savedHash && !files.length
      ? null
      : { elements, appState, hash };
  }

  private getUnsavedFiles(elements: readonly ExcalidrawElement[]) {
    const files = this.editor!.getFiles();
    const unsaved = new Map<FileId, BinaryFileData>();
    for (const element of elements) {
      if (
        isInitializedImageElement(element) &&
        !element.isDeleted &&
        files[element.fileId] &&
        !this.savedFileIds.has(element.fileId)
      ) {
        unsaved.set(element.fileId, files[element.fileId]);
      }
    }
    return [...unsaved.values()];
  }

  // ---------------------------------------------------------------------------
  // localStorage
  // ---------------------------------------------------------------------------

  /** to be called whenever this tab's scene is saved to localStorage */
  onSavedLocally = () => {
    if (this.editor) {
      this.isLocalSceneStale = false;
      writeLocalDiagram({
        id: this.diagram?.id ?? null,
        name: this.diagram?.name ?? "",
        version: this.diagram?.version ?? 0,
        isUnsaved: !!this.getUnsaved(),
      });
    }
  };

  private updateLocalDiagram() {
    const local = readLocalDiagram();
    if (local?.tab !== TAB_ID || this.isLocalSceneStale) {
      return;
    }
    try {
      if (!LocalData.isLocalSceneOutdated) {
        this.onSavedLocally();
      } else if (local.id === this.diagram?.id) {
        // there was no space for the current scene: never prefer the old one
        // over the server's
        writeLocalDiagram({ ...local, isUnsaved: false });
      }
    } catch (error: any) {
      console.error(error);
    }
  }

  /** whether closing the tab would lose changes */
  hasChangesOnlyInMemory = () =>
    !!this.getUnsaved() &&
    (readLocalDiagram()?.tab !== TAB_ID || LocalData.isLocalSceneOutdated);

  /** whether the scene in localStorage is of the diagram open in this tab */
  isLocalSceneOfOpenDiagram = () => {
    const local = readLocalDiagram();
    return (
      !this.editor ||
      ((local?.id ?? null) === (this.diagram?.id ?? null) &&
        (local?.version ?? 0) >= (this.diagram?.version ?? 0))
    );
  };

  /** to be called after showing the scene from localStorage (of another tab) */
  onLocalSceneShown = (scene: DiagramScene) => {
    const local = readLocalDiagram();
    if (!this.editor || !local?.id) {
      return;
    }
    this.setDiagram({
      id: local.id,
      name: local.name,
      version: local.version,
    });
    this.savedElementIds = new Set(scene.elements.map(({ id }) => id));
    this.savedHash = local.isUnsaved
      ? null
      : hashScene(scene.elements, {
          ...this.editor.getAppState(),
          ...scene.appState,
        });
  };

  // ---------------------------------------------------------------------------
  // loading
  // ---------------------------------------------------------------------------

  /** finds the diagram to show when the app is opened */
  load = async (localScene: DiagramScene): Promise<LoadedDiagram> => {
    const local = readLocalDiagram();
    const tab = readTabDiagram();

    if (tab && tab.id === null && local?.id) {
      // the tab has a new canvas, localStorage another tab's diagram
      return {
        scene: { elements: [], appState: localScene.appState },
        diagram: null,
        remote: null,
        isUnsaved: false,
      };
    }
    if (tab?.id && tab.id !== local?.id) {
      try {
        return this.fromRemote(await diagramsApi.get(tab.id), localScene);
      } catch (error: any) {
        // show what there is in localStorage
        console.warn(error);
      }
    }
    return this.loadLocal(local, localScene);
  };

  private fromRemote(
    remote: Diagram,
    localScene: DiagramScene,
    scrollToContent = true,
  ): LoadedDiagram {
    return {
      scene: {
        elements: remote.scene.elements,
        // the user's preferences aren't saved with the diagram
        appState: {
          ...localScene.appState,
          ...remote.scene.appState,
          name: remote.name,
        },
      },
      diagram: { id: remote.id, name: remote.name, version: remote.version },
      remote,
      isUnsaved: false,
      scrollToContent,
    };
  }

  private async loadLocal(
    local: LocalDiagram | null,
    localScene: DiagramScene,
  ): Promise<LoadedDiagram> {
    if (!local?.id) {
      return {
        scene: localScene,
        diagram: null,
        remote: null,
        isUnsaved: true,
      };
    }
    const diagram = {
      id: local.id,
      name: local.name,
      version: local.version,
    };
    let remote: Diagram;
    try {
      remote = await diagramsApi.get(local.id);
    } catch (error: any) {
      return {
        scene: localScene,
        // if it's gone from the server, save it again: this may be the only
        // copy left
        diagram: error.status === 404 ? { ...diagram, version: 0 } : diagram,
        remote: null,
        isUnsaved: local.isUnsaved || error.status === 404,
      };
    }
    if (!local.isUnsaved) {
      return this.fromRemote(remote, localScene, false);
    }
    const isUpToDate =
      remote.version === local.version ||
      includesChangesOf(localScene.elements, remote.scene.elements);
    return {
      scene: localScene,
      diagram: {
        id: remote.id,
        name: remote.name,
        version: isUpToDate ? remote.version : local.version,
      },
      remote,
      isUnsaved: true,
      isConflict: !isUpToDate,
    };
  }

  /**
   * To be called right before the scene is given to the editor.
   *
   * @param loaded `null` for a scene that isn't a diagram
   */
  start = (
    editor: ExcalidrawImperativeAPI,
    isCollaborating: () => boolean,
    loaded: LoadedDiagram | null,
  ) => {
    this.editor = editor;
    this.isCollaborating = isCollaborating;
    LocalData.onSceneSaved = this.onSavedLocally;
    this.setDiagram(loaded?.diagram ?? null);
    this.setSaved({
      elements: loaded?.remote?.scene.elements ?? [],
      fileIds: loaded?.remote?.fileIds ?? [],
    });
    this.savedHash = null;
    this.isSavedSceneLoading = !!loaded?.diagram && !loaded.isUnsaved;
    this.setStatus(loaded?.isConflict ? "conflict" : "saved");
  };

  /** loads the images of the open diagram */
  loadFiles = async (elements: readonly ExcalidrawElement[]) => {
    const { editor, diagram } = this;
    if (!editor) {
      return;
    }
    const files = editor.getFiles();
    const fileIds = [
      ...new Set(
        elements
          .filter(isInitializedImageElement)
          .map((element) => element.fileId)
          .filter((fileId) => !files[fileId]),
      ),
    ];
    if (!fileIds.length) {
      return;
    }
    const { loadedFiles, erroredFiles } = await LocalData.fileStorage.getFiles(
      fileIds,
    );
    const remoteFiles: BinaryFileData[] = [];
    if (diagram) {
      await Promise.all(
        [...erroredFiles.keys()].map(async (fileId) => {
          try {
            remoteFiles.push(await diagramsApi.getFile(diagram.id, fileId));
          } catch (error: any) {
            console.error(error);
          }
        }),
      );
    }
    FileStatusStore.updateStatuses(
      remoteFiles.map((file) => [file.id, "loaded"]),
    );
    if (editor.isDestroyed || this.diagram?.id !== diagram?.id) {
      return;
    }
    editor.addFiles([...loadedFiles, ...remoteFiles]);

    const missing = fileIds.length - loadedFiles.length - remoteFiles.length;
    if (missing) {
      editor.setToast({
        message: `${missing} image(s) of this diagram couldn't be loaded.`,
        closable: true,
      });
    }
  };

  // ---------------------------------------------------------------------------
  // saving
  // ---------------------------------------------------------------------------

  /** to be called on each change of the editor (a hot path) */
  onChange = () => {
    if (!this.editor) {
      return;
    }
    if (this.isSavedSceneLoading) {
      this.isSavedSceneLoading = false;
      this.savedHash = hashScene(
        this.editor.getSceneElementsIncludingDeleted(),
        this.editor.getAppState(),
      );
    }
    this.scheduleSave(SAVE_INTERVAL);
  };

  private scheduleSave(delay: number) {
    this.timer ??= window.setTimeout(async () => {
      this.timer = null;
      const unsaved = this.getUnsaved();
      if (!unsaved || this.status === "conflict") {
        return;
      }
      if (
        this.saving ||
        // don't create a diagram for an element that may not get finished
        (!this.diagram &&
          (unsaved.appState.newElement || unsaved.appState.editingTextElement))
      ) {
        this.scheduleSave(SAVE_INTERVAL);
        return;
      }
      const isSaved = await this.save();
      if (this.getUnsaved()) {
        this.scheduleSave(isSaved ? SAVE_INTERVAL : RETRY_INTERVAL);
      }
    }, delay);
  }

  private cancelScheduledSave() {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** saves all changes, and resolves to whether that succeeded */
  flush = async (): Promise<boolean> => {
    while (true) {
      await this.saving;
      if (!this.getUnsaved()) {
        return true;
      }
      if (this.status === "conflict" || !(await this.save())) {
        return false;
      }
    }
  };

  private save(): Promise<boolean> {
    // or else a pending retry would delay the next save
    this.cancelScheduledSave();
    this.saving ??= this._save().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  private async _save(): Promise<boolean> {
    const unsaved = this.getUnsaved();
    if (!unsaved) {
      return true;
    }
    const { elements, appState, hash } = unsaved;

    let { diagram } = this;
    if (!diagram || this.isSceneReplaced(elements)) {
      const previous = diagram;
      diagram = { id: nanoid(), name: getNewDiagramName(appState), version: 0 };
      this.setDiagram(diagram);
      this.setSaved({ elements: [], fileIds: [] });
      this.editor!.updateScene({ appState: { name: diagram.name } });
      if (previous) {
        this.editor!.setToast({
          message: `Opened as a new diagram. "${previous.name}" is unchanged.`,
          closable: true,
        });
      }
    }

    this.setStatus("saving");
    try {
      const scene = {
        elements: getNonDeletedElements(elements),
        appState: clearAppStateForDatabase(appState),
      };
      const saved = await this.saveScene(diagram, scene, elements);
      if (!saved) {
        this.setStatus("conflict");
        return false;
      }
      this.setDiagram({ ...this.diagram!, version: saved.version });
      this.savedHash = hash;
      this.savedElementIds = new Set(scene.elements.map(({ id }) => id));

      for (const file of this.getUnsavedFiles(elements)) {
        await diagramsApi.saveFile(diagram.id, file);
        this.savedFileIds.add(file.id);
      }
      this.setStatus("saved");
      return true;
    } catch (error: any) {
      console.error(error);
      this.setStatus("failed");
      return false;
    } finally {
      this.updateLocalDiagram();
    }
  }

  /** resolves to `null` if the diagram was changed elsewhere */
  private async saveScene(
    { id, name, version }: OpenDiagram,
    scene: DiagramScene,
    elements: readonly ExcalidrawElement[],
  ) {
    let baseVersion = version;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await diagramsApi.save(id, { name, scene, baseVersion });
      } catch (error: any) {
        if (!(error instanceof DiagramsApiError)) {
          throw error;
        }
        if (error.status === 404) {
          // deleted elsewhere, but still edited here
          baseVersion = 0;
          this.savedFileIds.clear();
        } else if (error.status === 409) {
          // may as well be our own changes, saved by another tab or by
          // a request whose response got lost
          const remote = await diagramsApi.get(id);
          if (!includesChangesOf(elements, remote.scene.elements)) {
            return null;
          }
          baseVersion = remote.version;
          this.savedFileIds = new Set(remote.fileIds);
        } else {
          throw error;
        }
      }
    }
    return null;
  }

  /**
   * Whether another scene took the place of the diagram's one. Elements that
   * the user deletes stay in the scene (as deleted), so this isn't the case
   * after deleting everything.
   */
  private isSceneReplaced(elements: readonly ExcalidrawElement[]) {
    return (
      this.savedElementIds.size > 0 &&
      getNonDeletedElements(elements).length > 0 &&
      !elements.some((element) => this.savedElementIds.has(element.id))
    );
  }

  // ---------------------------------------------------------------------------
  // switching
  // ---------------------------------------------------------------------------

  private show(remote: Diagram | null, { keepViewport = false } = {}) {
    const editor = this.editor!;
    const previous = editor.getAppState();
    const { scrollX, scrollY, zoom } = keepViewport
      ? previous
      : getDefaultAppState();

    const elements = restoreElements(remote?.scene.elements, null, {
      repairBindings: true,
    });
    const { viewBackgroundColor } = getDefaultAppState();
    const appState = {
      ...restoreAppState(
        { viewBackgroundColor, ...remote?.scene.appState },
        // the user's preferences
        clearAppStateForLocalStorage(previous),
      ),
      scrollX,
      scrollY,
      zoom,
      name: remote?.name ?? null,
      // or else saving to the current file would overwrite another diagram's
      fileHandle: null,
      selectedElementIds: {},
      previousSelectedElementIds: {},
      selectedGroupIds: {},
      editingGroupId: null,
      isLoading: false,
    };

    this.setDiagram(
      remote && { id: remote.id, name: remote.name, version: remote.version },
    );
    this.setSaved({
      elements: remote?.scene.elements ?? [],
      fileIds: remote?.fileIds ?? [],
    });
    this.isSavedSceneLoading = false;
    this.isLocalSceneStale = true;
    this.cancelScheduledSave();

    // clears the undo history, too
    editor.resetScene();
    editor.updateScene({
      elements,
      appState,
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    this.savedHash = remote
      ? hashScene(editor.getSceneElementsIncludingDeleted(), appState)
      : null;
    this.setStatus("saved");

    if (elements.length && !keepViewport) {
      editor.setViewport({
        target: editor.getSceneElements(),
        fit: "scale-down",
        animation: false,
      });
    }
    this.loadFiles(elements);
  }

  private async flushOrThrow() {
    if (!(await this.flush())) {
      throw new Error(
        "The open diagram has changes that couldn't be saved, so it was kept open.",
      );
    }
  }

  open = async (id: string) => {
    if (id === this.diagram?.id || !this.editor) {
      return;
    }
    const remote = await diagramsApi.get(id);
    // last, so that nothing can be drawn between saving and switching
    await this.flushOrThrow();
    this.show(remote);
  };

  createNew = async () => {
    if (this.editor) {
      await this.flushOrThrow();
      this.show(null);
    }
  };

  rename = async (id: string, name: string) => {
    const renamed = await diagramsApi.rename(id, name);
    if (this.diagram?.id === id) {
      this.setDiagram({ ...this.diagram, name: renamed.name });
      this.editor?.updateScene({ appState: { name: renamed.name } });
      this.updateLocalDiagram();
    }
  };

  delete = async (id: string) => {
    if (this.diagram?.id !== id) {
      await diagramsApi.delete(id);
      return;
    }
    // or else a save could bring it back
    this.isDeleting = true;
    try {
      await this.saving;
      await diagramsApi.delete(id);
      this.show(null);
    } finally {
      this.isDeleting = false;
    }
  };

  /** shows changes made elsewhere, unless there are changes here, too */
  refresh = async () => {
    const { diagram } = this;
    const canRefresh = () => {
      const appState = this.editor?.getAppState();
      return (
        !!diagram?.version &&
        diagram === this.diagram &&
        !!appState &&
        !appState.newElement &&
        !appState.editingTextElement &&
        !this.saving &&
        !this.isCollaborating() &&
        !this.isSavedSceneLoading &&
        !this.getUnsaved()
      );
    };
    if (!canRefresh()) {
      return;
    }
    try {
      const remote = await diagramsApi.getIfNewer(
        diagram!.id,
        diagram!.version,
      );
      if (remote && canRefresh()) {
        this.show(remote, { keepViewport: true });
      }
    } catch (error: any) {
      console.warn(error);
    }
  };

  // ---------------------------------------------------------------------------
  // conflicts
  // ---------------------------------------------------------------------------

  /** keeps both: what's on the canvas becomes a diagram of its own */
  resolveConflictWithCopy = async () => {
    if (this.status !== "conflict" || !this.diagram) {
      return;
    }
    const name = `${this.diagram.name} (copy)`;
    this.setDiagram({ id: nanoid(), name, version: 0 });
    this.setSaved({ elements: [], fileIds: [] });
    this.savedHash = null;
    this.setStatus("saving");
    this.editor?.updateScene({ appState: { name } });
    if (!(await this.flush())) {
      this.scheduleSave(RETRY_INTERVAL);
    }
  };

  /** drops what's on the canvas */
  resolveConflictWithRemote = async () => {
    if (this.status === "conflict" && this.diagram) {
      this.show(await diagramsApi.get(this.diagram.id));
    }
  };
}

export const diagramSync = new DiagramSync();
