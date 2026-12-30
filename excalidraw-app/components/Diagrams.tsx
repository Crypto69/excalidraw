import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import Spinner from "@excalidraw/excalidraw/components/Spinner";
import { TextField } from "@excalidraw/excalidraw/components/TextField";
import {
  file,
  pencilIcon,
  PlusIcon,
  searchIcon,
  TrashIcon,
} from "@excalidraw/excalidraw/components/icons";
import { KEYS } from "@excalidraw/common";
import clsx from "clsx";
import { useEffect, useRef, useState } from "react";

import { atom, useAtomValue, useSetAtom } from "../app-jotai";
import {
  diagramStatusAtom,
  diagramSync,
  openDiagramAtom,
} from "../data/DiagramSync";
import { diagramsApi } from "../data/diagramsApi";

import "./Diagrams.scss";

import type { DiagramStatus } from "../data/DiagramSync";
import type { DiagramMeta } from "../data/diagramsApi";

/** whether the dialog is open */
export const diagramsDialogAtom = atom(false);

const STATUS_LABELS: Record<DiagramStatus, string> = {
  saved: "Saved",
  saving: "Saving...",
  failed: "Not saved, retrying",
  conflict: "Changed elsewhere",
};

/** from which number of diagrams on the list can be searched */
const SEARCH_THRESHOLD = 8;

export const createNewDiagram = async (onError: (message: string) => void) => {
  try {
    await diagramSync.createNew();
  } catch (error: any) {
    onError(error.message);
  }
};

export const DiagramsTrigger = ({ iconOnly }: { iconOnly: boolean }) => {
  const diagram = useAtomValue(openDiagramAtom);
  const status = useAtomValue(diagramStatusAtom);
  const setIsOpen = useSetAtom(diagramsDialogAtom);

  const name = diagram?.name ?? "New diagram";
  const statusLabel =
    diagram || status !== "saved" ? STATUS_LABELS[status] : "Empty";

  return (
    <button
      type="button"
      className="diagrams-trigger"
      onClick={() => setIsOpen(true)}
      title={`${name} (${statusLabel}). Open my diagrams`}
      data-testid="diagrams-trigger"
    >
      <span className="diagrams-trigger__icon">{file}</span>
      {!iconOnly && (
        <span className="diagrams-trigger__text">
          <span className="diagrams-trigger__name">{name}</span>
          <span
            className={clsx("diagrams-trigger__status", {
              "diagrams-trigger__status--warning":
                status === "failed" || status === "conflict",
            })}
          >
            {statusLabel}
          </span>
        </span>
      )}
    </button>
  );
};

/** lets the user decide when the open diagram was changed elsewhere, too */
export const DiagramConflict = ({
  onError,
}: {
  onError: (message: string) => void;
}) => {
  const status = useAtomValue(diagramStatusAtom);
  if (status !== "conflict") {
    return null;
  }
  const resolve = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error: any) {
      onError(error.message);
    }
  };
  return (
    <div className="diagram-conflict" role="alert">
      <span>
        This diagram was also changed in another tab or on another device.
      </span>
      <div className="diagram-conflict__actions">
        <FilledButton
          label="Keep both"
          title="Save what you see here as a copy"
          onClick={() => resolve(diagramSync.resolveConflictWithCopy)}
        />
        <FilledButton
          variant="outlined"
          color="danger"
          label="Discard mine"
          title="Drop your changes and show the other version"
          onClick={() => resolve(diagramSync.resolveConflictWithRemote)}
        />
      </div>
    </div>
  );
};

const DiagramRow = ({
  diagram,
  isOpen,
  onOpen,
  onRename,
  onDelete,
  onEditEnd,
}: {
  diagram: DiagramMeta;
  isOpen: boolean;
  onOpen: () => void;
  onRename: (name: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onEditEnd: () => void;
}) => {
  const [mode, setMode] = useState<"view" | "rename" | "delete">("view");
  const endEdit = () => {
    setMode("view");
    onEditEnd();
  };
  const [name, setName] = useState(diagram.name);

  if (mode === "rename") {
    const submit = async () => {
      if (name.trim() && name.trim() !== diagram.name) {
        await onRename(name.trim());
      }
      endEdit();
    };
    return (
      <li className="diagrams-row diagrams-row--editing">
        <TextField
          value={name}
          onChange={setName}
          selectOnRender
          fullWidth
          onKeyDown={(event) => {
            if (event.key === KEYS.ENTER) {
              submit();
            } else if (event.key === KEYS.ESCAPE) {
              // don't close the dialog
              event.stopPropagation();
              endEdit();
            }
          }}
        />
        <FilledButton label="Rename" onClick={submit} />
        <FilledButton
          variant="outlined"
          color="muted"
          label="Cancel"
          onClick={endEdit}
        />
      </li>
    );
  }

  if (mode === "delete") {
    return (
      <li className="diagrams-row diagrams-row--editing">
        <span className="diagrams-row__question">
          Delete &quot;{diagram.name}&quot;? This can&apos;t be undone.
        </span>
        <FilledButton color="danger" label="Delete" onClick={onDelete} />
        <FilledButton
          variant="outlined"
          color="muted"
          label="Cancel"
          onClick={endEdit}
        />
      </li>
    );
  }

  return (
    <li className={clsx("diagrams-row", { "diagrams-row--open": isOpen })}>
      <button type="button" className="diagrams-row__open" onClick={onOpen}>
        <span className="diagrams-row__name">{diagram.name}</span>
        <span className="diagrams-row__date">
          {isOpen && "Open now, "}
          {isOpen ? "edited " : "Edited "}
          {new Date(diagram.updatedAt).toLocaleString(undefined, {
            dateStyle: "medium",
            timeStyle: "short",
          })}
        </span>
      </button>
      <button
        type="button"
        className="diagrams-row__action"
        title="Rename"
        aria-label={`Rename ${diagram.name}`}
        onClick={() => {
          setName(diagram.name);
          setMode("rename");
        }}
      >
        {pencilIcon}
      </button>
      <button
        type="button"
        className="diagrams-row__action"
        title="Delete"
        aria-label={`Delete ${diagram.name}`}
        onClick={() => setMode("delete")}
      >
        {TrashIcon}
      </button>
    </li>
  );
};

export const DiagramsDialog = () => {
  const openDiagram = useAtomValue(openDiagramAtom);
  const setIsOpen = useSetAtom(diagramsDialogAtom);

  const [diagrams, setDiagrams] = useState<DiagramMeta[] | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");

  const contentRef = useRef<HTMLDivElement>(null);
  // the focused button or input goes away, and the dialog's shortcuts only
  // work while the focus is inside
  const restoreFocus = () => contentRef.current?.focus();

  /** resolves to whether it succeeded */
  const run = async (action: () => Promise<unknown>) => {
    setError("");
    try {
      await action();
      return true;
    } catch (error: any) {
      setError(error.message);
      return false;
    }
  };

  const loadList = async () => {
    setDiagrams(await diagramsApi.list());
  };

  useEffect(() => {
    run(async () => {
      // so that the list is up to date
      await diagramSync.flush();
      await loadList();
    });
  }, []);

  const close = () => setIsOpen(false);

  const runAndClose = async (action: () => Promise<unknown>) => {
    if (await run(action)) {
      close();
    }
  };

  const filtered = diagrams?.filter((diagram) =>
    diagram.name.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <Dialog
      className="diagrams-dialog"
      size="small"
      title="My diagrams"
      onCloseRequest={close}
      showCloseButton
    >
      <div className="diagrams-dialog__header" ref={contentRef} tabIndex={-1}>
        <FilledButton
          icon={PlusIcon}
          label="New diagram"
          onClick={() => runAndClose(diagramSync.createNew)}
        />
        {diagrams && diagrams.length >= SEARCH_THRESHOLD && (
          <TextField
            type="search"
            icon={searchIcon}
            placeholder="Search by name"
            value={query}
            onChange={setQuery}
            fullWidth
          />
        )}
      </div>
      {error && (
        <div className="diagrams-dialog__error" role="alert">
          {error}
        </div>
      )}
      {!filtered && !error && <Spinner />}
      {filtered && !filtered.length && (
        <p className="diagrams-dialog__empty">
          {query
            ? "No diagram with that name."
            : "Nothing here yet. What you draw is saved automatically."}
        </p>
      )}
      {filtered && filtered.length > 0 && (
        <ul className="diagrams-dialog__list">
          {filtered.map((diagram) => (
            <DiagramRow
              key={diagram.id}
              diagram={diagram}
              isOpen={diagram.id === openDiagram?.id}
              onEditEnd={restoreFocus}
              onOpen={() => runAndClose(() => diagramSync.open(diagram.id))}
              onRename={async (name) => {
                await run(async () => {
                  await diagramSync.rename(diagram.id, name);
                  await loadList();
                });
              }}
              onDelete={async () => {
                await run(async () => {
                  await diagramSync.delete(diagram.id);
                  await loadList();
                });
                restoreFocus();
              }}
            />
          ))}
        </ul>
      )}
    </Dialog>
  );
};
