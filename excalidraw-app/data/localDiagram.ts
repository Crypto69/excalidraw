/**
 * Which diagram the scene in localStorage belongs to.
 *
 * All tabs share that scene: it's of whichever tab was edited last. So each
 * tab also remembers its own diagram (in sessionStorage), and only takes over
 * the scene from localStorage if it's of the same diagram.
 */

import { nanoid } from "nanoid";

import { STORAGE_KEYS } from "../app_constants";

export type LocalDiagram = {
  /** `null` for a canvas that isn't saved as a diagram (yet) */
  id: string | null;
  name: string;
  /** version on the server that the scene is based on (0: none) */
  version: number;
  /** whether the scene has changes that the server doesn't */
  isUnsaved: boolean;
  /** the tab that wrote the scene */
  tab: string;
};

const NEW_DIAGRAM = "new";

export const TAB_ID = nanoid();

export const readLocalDiagram = (): LocalDiagram | null => {
  try {
    return JSON.parse(
      localStorage.getItem(STORAGE_KEYS.LOCAL_STORAGE_DIAGRAM) || "null",
    );
  } catch (error: any) {
    console.error(error);
    return null;
  }
};

/** to be called only when the scene in localStorage is this tab's */
export const writeLocalDiagram = (diagram: Omit<LocalDiagram, "tab">) => {
  localStorage.setItem(
    STORAGE_KEYS.LOCAL_STORAGE_DIAGRAM,
    JSON.stringify({ ...diagram, tab: TAB_ID }),
  );
};

/**
 * `id` is `null` for a new canvas. The result is `null` if the tab was just
 * opened.
 */
export const readTabDiagram = (): { id: string | null } | null => {
  try {
    const value = sessionStorage.getItem(STORAGE_KEYS.SESSION_STORAGE_DIAGRAM);
    return value ? { id: value === NEW_DIAGRAM ? null : value } : null;
  } catch (error: any) {
    console.error(error);
    return null;
  }
};

export const writeTabDiagram = (id: string | null) => {
  try {
    sessionStorage.setItem(
      STORAGE_KEYS.SESSION_STORAGE_DIAGRAM,
      id ?? NEW_DIAGRAM,
    );
  } catch (error: any) {
    console.error(error);
  }
};
