import { getCurrentWebview } from '@tauri-apps/api/webview';
import { message, open } from '@tauri-apps/plugin-dialog';
import { getMatches } from '@tauri-apps/plugin-cli';
import { sortBy } from 'lodash-es';
import React from 'react';
import { Outlet, useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import { useKey, useKeyPressEvent } from 'react-use';
import { api } from '../../api';
import { getBasename, getFileExtension } from '../../common/functions';
import { useFileListFocusContext } from '../../components/file-list/fileListFocusContext';
import { useSettingsContext } from '../../components/settings/SettingsContext';
import { SaveImageResult } from '../../model/model';
import { File, useOrganizerContext } from '../main-screen/organizerContext';

export const UNTAGGED_FILTER = '__UNTAGGED';
export const TAG_KEY_PATTERN = /^[a-z0-9]$/;
const IMAGE_EXTENSIONS = ['svg', 'png', 'jpeg', 'jpg', 'webp', 'gif', 'jxl'];

// a focused control or open dialog keeps its own meaning of keys like space and enter
function isControlFocused(event: KeyboardEvent) {
    return (
        event.target instanceof HTMLElement &&
        event.target.closest(
            'button, a, input, textarea, select, [role="switch"], [role="checkbox"], [role="dialog"], [role="alertdialog"]',
        ) !== null
    );
}

// One decision about a single image, as needed to take it back. index: its position in the list it came from.
type HistoryEntry =
    | { kind: 'accept'; file: File; index: number; marked: boolean }
    | { kind: 'reject'; file: File; index: number; trashed: boolean }
    | { kind: 'unaccept'; file: File; index: number };

function insertAt(files: File[], index: number, file: File) {
    return [...files.slice(0, index), file, ...files.slice(index)];
}

export interface ImageRouteContextValue {
    unreviewedFiles: File[];
    filteredAcceptedFiles: File[];
    fileTags: string[];
    selectedTags: string[];
    setSelectedTags: React.Dispatch<React.SetStateAction<string[]>>;
    saveImageResult?: SaveImageResult;
    saveDialogOpen: boolean;
    setSaveDialogOpen: React.Dispatch<React.SetStateAction<boolean>>;
    deleteConfirmationOpen: boolean;
    setDeleteConfirmationOpen: React.Dispatch<React.SetStateAction<boolean>>;
    importImages: () => void;
    saveImages: () => void;
    acceptAllFiles: () => void;
    unacceptFiles: () => void;
    clearUnreviewedImages: () => void;
    saveDeleteUnreviewedImages: () => void;
    moveFilesLeft: (listId: string, paths: string[]) => Promise<void>;
    tagFile: (mode: 'unreviewed' | 'accepted', index: number | null, tag?: string) => void;
    filteredIndexToUnfiltered: (index: number | null) => number | null;
    select: (id: string | null, index: number | null) => void;
    markedPaths: string[];
    markedFiles: MarkedFile[];
    markUpTo: (listId: string, index: number) => void;
    clearMarked: () => void;
    acceptMarkedFile: (path: string, tag?: string) => void;
    rejectMarkedFiles: (paths: string[]) => Promise<void>;
    addMergedFile: (path: string) => void;
}

export interface MarkedFile {
    file: File;
    list: 'unreviewed' | 'accepted';
}

export function useImageRoute() {
    return useOutletContext<ImageRouteContextValue>();
}

export function ImageRoute() {
    const { unreviewedFiles, setUnreviewedFiles, acceptedFiles, setAcceptedFiles, markedPaths, setMarkedPaths } =
        useOrganizerContext();
    const { settings } = useSettingsContext();
    const { fileListId, selectedIndex, setFocus, setFiles } = useFileListFocusContext();
    const location = useLocation();
    const navigate = useNavigate();
    // the comparison view has its own per-image controls; the list shortcuts must not fire there
    const onComparePage = location.pathname.startsWith('/image/compare');

    const [saveImageResult, setSaveImageResult] = React.useState<SaveImageResult | undefined>();
    // kept here rather than in the dialog, which remounts whenever the list view is re-entered
    const [saveDialogOpen, setSaveDialogOpen] = React.useState<boolean>(false);
    const [selectedTags, setSelectedTags] = React.useState<string[]>([]);
    const [deleteConfirmationOpen, setDeleteConfirmationOpen] = React.useState<boolean>(false);
    const [draggingFiles, setDraggingFiles] = React.useState(false);
    const [history, setHistory] = React.useState<HistoryEntry[]>([]);
    const undoingRef = React.useRef(false);
    // an image to select once the lists have updated, so the index is right even with a tag filter
    const [pendingSelect, setPendingSelect] = React.useState<{ listId: string; path: string } | null>(null);

    const fileTags = React.useMemo(() => {
        const tags = new Set(acceptedFiles.map((file) => file.tag));
        return sortBy([...tags].filter((tag) => tag !== undefined) as string[]);
    }, [acceptedFiles]);

    React.useEffect(() => {
        setSelectedTags((tags) => tags.filter((tag) => fileTags.includes(tag)));
    }, [setSelectedTags, fileTags]);

    const filteredAcceptedFiles = React.useMemo(() => {
        if (selectedTags.length === 0) {
            return acceptedFiles;
        } else {
            const untaggedFilterActive = selectedTags.includes(UNTAGGED_FILTER);
            return acceptedFiles.filter(
                (file) =>
                    (file.tag && selectedTags.includes(file.tag)) || (untaggedFilterActive && file.tag === undefined),
            );
        }
    }, [acceptedFiles, selectedTags]);

    async function importImages() {
        const files = await open({
            multiple: true,
            directory: false,
            filters: [
                {
                    extensions: IMAGE_EXTENSIONS,
                    name: 'image-filter',
                },
            ],
        });

        if (files) addImages(typeof files === 'string' ? [files] : files);
    }

    async function saveImages() {
        const dir = await open({ directory: true });
        if (dir === null) return;

        const result = await api.saveFiles(
            filteredAcceptedFiles,
            Array.isArray(dir) ? dir[0] : dir,
            settings.saveAction,
            settings.sortVariant,
        );
        if (Object.keys(result.renamed_files).length > 0) {
            setAcceptedFiles((acceptedFiles) =>
                acceptedFiles.map((file) =>
                    file.path in result.renamed_files ? { path: result.renamed_files[file.path], tag: file.tag } : file,
                ),
            );
        }
        setSaveImageResult(result);
        setSaveDialogOpen(true);
        // the saved images have been copied or moved already, taking back their acceptance would mislead
        setHistory([]);
    }

    function acceptFile(index: number | null, tag?: string) {
        if (index === null) return;

        const file = unreviewedFiles[index];
        const marked = markedPaths.includes(file.path);
        setHistory((prev) => [...prev, { kind: 'accept', file: { ...file }, index, marked }]);
        setUnreviewedFiles((unreviewedFiles) => [
            ...unreviewedFiles.slice(0, index),
            ...unreviewedFiles.slice(index + 1),
        ]);
        setAcceptedFiles((acceptedFiles) => [...acceptedFiles, tag === undefined ? file : { ...file, tag }]);
    }

    async function rejectFile(index: number | null) {
        if (index === null) return;
        if (settings.deleteRemovedUnreviewedFiles) {
            const result = await api.saveDeleteFiles([unreviewedFiles[index]]);
            if (!result.success) {
                return;
            }
        }
        const trashed = settings.deleteRemovedUnreviewedFiles;
        setHistory((prev) => [...prev, { kind: 'reject', file: { ...unreviewedFiles[index] }, index, trashed }]);
        setUnreviewedFiles((unreviewedFiles) => [
            ...unreviewedFiles.slice(0, index),
            ...unreviewedFiles.slice(index + 1),
        ]);
    }

    function unacceptFile(index: number | null) {
        if (index === null) return;

        const file = acceptedFiles[index];
        setHistory((prev) => [...prev, { kind: 'unaccept', file: { ...file }, index }]);
        setAcceptedFiles((acceptedFiles) => [...acceptedFiles.slice(0, index), ...acceptedFiles.slice(index + 1)]);
        setUnreviewedFiles((unreviewedFiles) => [...unreviewedFiles, file]);
    }

    function filteredIndexToUnfiltered(index: number | null) {
        if (index === null) return null;
        const path = filteredAcceptedFiles[index].path;
        const i = acceptedFiles.findIndex((file) => file.path === path);
        return i === -1 ? null : i;
    }

    function tagFile(mode: 'unreviewed' | 'accepted', index: number | null, tag?: string) {
        if (index === null) return;

        (mode === 'unreviewed' ? setUnreviewedFiles : setAcceptedFiles)((files) => {
            const newFiles = [...files];
            newFiles[index].tag = tag;
            return newFiles;
        });
    }

    function acceptAllFiles() {
        setAcceptedFiles((acceptedFiles) => [...acceptedFiles, ...unreviewedFiles]);
        setUnreviewedFiles([]);
    }

    function unacceptFiles() {
        setUnreviewedFiles((unreviewedFiles) => [...unreviewedFiles, ...filteredAcceptedFiles]);
        const affectedPaths = new Set(filteredAcceptedFiles.map((file) => file.path));
        setAcceptedFiles((acceptedFiles) => acceptedFiles.filter((file) => !affectedPaths.has(file.path)));
    }

    function clearUnreviewedImages() {
        if (settings.deleteRemovedUnreviewedFiles) {
            setDeleteConfirmationOpen(true);
        } else {
            setUnreviewedFiles([]);
        }
    }

    async function saveDeleteUnreviewedImages() {
        if (settings.deleteRemovedUnreviewedFiles) {
            const result = await api.saveDeleteFiles(unreviewedFiles);
            if (result.success) {
                setUnreviewedFiles([]);
            } else {
                setUnreviewedFiles((files) => files.filter((file) => result.failed_files.includes(file.path)));
            }
        }
    }

    // lets async actions see the lists and selection as they are after awaiting
    const latestRef = React.useRef({
        unreviewedFiles,
        acceptedFiles,
        filteredAcceptedFiles,
        fileListId,
        selectedIndex,
    });
    latestRef.current = { unreviewedFiles, acceptedFiles, filteredAcceptedFiles, fileListId, selectedIndex };

    // Adds images that are in neither list yet; other files (and folders) are skipped.
    const addImages = React.useCallback(
        (paths: string[]) => {
            const known = new Set(latestRef.current.acceptedFiles.map((file) => file.path));
            const images = paths.filter(
                (path) => IMAGE_EXTENSIONS.includes(getFileExtension(path)?.toLowerCase() ?? '') && !known.has(path),
            );
            if (images.length === 0) return;
            setUnreviewedFiles((prev) => [
                ...prev,
                ...images.filter((path) => !prev.some((file) => file.path === path)).map((path) => ({ path })),
            ]);
        },
        [setUnreviewedFiles],
    );

    React.useEffect(() => {
        // Windows/Linux: files passed as CLI args
        getMatches()
            .then((matches) => {
                const fileArg = matches.args?.files?.value;
                const paths =
                    typeof fileArg === 'string'
                        ? [fileArg]
                        : Array.isArray(fileArg)
                          ? fileArg.filter((item): item is string => typeof item === 'string')
                          : [];
                addImages(paths);
            })
            .catch(console.error);

        // macOS: files buffered in Rust state before this listener was registered
        api.getOpenWithFiles().then(addImages).catch(console.error);

        // drag and drop from the file manager anywhere onto the window
        const unlisten = getCurrentWebview().onDragDropEvent(({ payload }) => {
            setDraggingFiles(payload.type === 'enter' || payload.type === 'over');
            if (payload.type === 'drop') addImages(payload.paths);
        });
        return () => {
            unlisten.then((stop) => stop()).catch(console.error);
        };
    }, [addImages]);

    // Moves several files one list to the left: accepted -> unreviewed -> removed (and trashed, depending on settings).
    async function moveFilesLeft(listId: string, paths: string[]) {
        const moved = new Set(paths);
        const isUnreviewed = listId === 'unreviewedFiles';

        if (isUnreviewed && settings.deleteRemovedUnreviewedFiles) {
            const result = await api.saveDeleteFiles(unreviewedFiles.filter((file) => moved.has(file.path)));
            // files that could not be deleted stay in the list
            result.failed_files.forEach((path) => moved.delete(path));
        }

        const latest = latestRef.current;
        const list = isUnreviewed ? latest.unreviewedFiles : latest.filteredAcceptedFiles;

        if (isUnreviewed) {
            setUnreviewedFiles((files) => files.filter((file) => !moved.has(file.path)));
        } else {
            // not the filtered list: files hidden by the tag filter would get lost
            const movedFiles = latest.acceptedFiles.filter((file) => moved.has(file.path));
            setAcceptedFiles((files) => files.filter((file) => !moved.has(file.path)));
            setUnreviewedFiles((files) => [...files, ...movedFiles]);
        }

        // keep the same image selected, or the next remaining one if it was moved itself
        if (latest.fileListId === listId && latest.selectedIndex !== null) {
            setFocus(listId, list.slice(0, latest.selectedIndex).filter((file) => !moved.has(file.path)).length);
        }
    }

    // --- Marked files (spacebar) for the comparison view ---

    // files can leave the lists in many ways (save, clear, reject, ...) — drop stale marks centrally
    React.useEffect(() => {
        setMarkedPaths((prev) => {
            const next = prev.filter(
                (path) => unreviewedFiles.some((f) => f.path === path) || acceptedFiles.some((f) => f.path === path),
            );
            return next.length === prev.length ? prev : next;
        });
    }, [unreviewedFiles, acceptedFiles, setMarkedPaths]);

    const markedFiles = React.useMemo<MarkedFile[]>(() => {
        const marked = new Set(markedPaths);
        return [
            ...unreviewedFiles
                .filter((file) => marked.has(file.path))
                .map((file) => ({ file, list: 'unreviewed' as const })),
            ...acceptedFiles
                .filter((file) => marked.has(file.path))
                .map((file) => ({ file, list: 'accepted' as const })),
        ];
    }, [markedPaths, unreviewedFiles, acceptedFiles]);

    // last image marked with space: the start of a range marked with shift + space
    const markAnchorRef = React.useRef<string | null>(null);

    function toggleMarked(path: string) {
        if (!markedPaths.includes(path)) markAnchorRef.current = path;
        setMarkedPaths((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));
    }

    // only adds marks, so several ranges can be combined
    function markRange(listId: string, from: number, to: number) {
        const paths = filesForId(listId)
            .slice(Math.min(from, to), Math.max(from, to) + 1)
            .map((file) => file.path);
        setMarkedPaths((prev) => [...new Set([...prev, ...paths])]);
    }

    function markFromAnchor(listId: string, index: number) {
        const files = filesForId(listId);
        const anchor = markAnchorRef.current;
        const from = files.findIndex((file) => file.path === anchor && markedPaths.includes(file.path));
        if (from === -1) markAnchorRef.current = files[index].path;
        markRange(listId, from === -1 ? index : from, index);
    }

    // shift + click: marks from the current image to the clicked one
    function markUpTo(listId: string, index: number) {
        if (fileListId === listId && selectedIndex !== null) {
            markRange(listId, selectedIndex, index);
        } else {
            // no current image in this list: start here
            select(listId, index);
            markRange(listId, index, index);
        }
    }

    function clearMarked() {
        setMarkedPaths([]);
    }

    function acceptMarkedFile(path: string, tag?: string) {
        const index = unreviewedFiles.findIndex((file) => file.path === path);
        if (index === -1) return;
        acceptFile(index, tag);
        // keep the same image selected, or the next one if it was accepted itself
        if (fileListId === 'unreviewedFiles' && selectedIndex !== null && index < selectedIndex) {
            setFocus(fileListId, selectedIndex - 1);
        }
        setMarkedPaths((prev) => prev.filter((p) => p !== path));
    }

    // Carries out the rejections collected in the comparison view.
    async function rejectMarkedFiles(paths: string[]) {
        const rejected = new Set(paths);
        const pathsIn = (files: File[]) => files.map((file) => file.path).filter((path) => rejected.has(path));
        const unreviewedPaths = pathsIn(unreviewedFiles);
        const acceptedPaths = pathsIn(acceptedFiles);

        if (unreviewedPaths.length > 0) await moveFilesLeft('unreviewedFiles', unreviewedPaths);
        if (acceptedPaths.length > 0) await moveFilesLeft('acceptedFiles', acceptedPaths);
        setMarkedPaths((prev) => prev.filter((path) => !rejected.has(path)));
    }

    // A freshly merged photo joins the unreviewed list (first position, so it leads the compare
    // grid) and is marked in the same render batch — the stale-mark cleanup sees both updates.
    function addMergedFile(path: string) {
        const latest = latestRef.current;
        if (!latest.unreviewedFiles.some((file) => file.path === path)) {
            setUnreviewedFiles((prev) => [{ path }, ...prev]);
            // keep the same image selected
            if (latest.fileListId === 'unreviewedFiles' && latest.selectedIndex !== null) {
                setFocus(latest.fileListId, latest.selectedIndex + 1);
            }
        }
        setMarkedPaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
    }

    // --- Selection + keyboard shortcuts (shared by both child routes) ---

    const filesForId = React.useCallback(
        (id: string) => (id === 'unreviewedFiles' ? unreviewedFiles : filteredAcceptedFiles),
        [unreviewedFiles, filteredAcceptedFiles],
    );

    const select = React.useCallback(
        (id: string | null, index: number | null) => {
            if (id === null || index === null) {
                setFocus(null, null);
                setFiles({ current: null, previous: null, next: null });
            } else {
                const arr = filesForId(id);
                setFocus(id, index);
                setFiles({
                    current: arr[index] ?? null,
                    previous: arr[index - 1] ?? null,
                    next: arr[index + 1] ?? null,
                });
            }
        },
        [filesForId, setFocus, setFiles],
    );

    // Keep the selection valid (and files.current fresh) whenever the active list changes.
    React.useEffect(() => {
        if (fileListId === null || selectedIndex === null) return;
        const arr = filesForId(fileListId);
        if (arr.length === 0) {
            select(fileListId, null);
        } else if (selectedIndex > arr.length - 1) {
            select(fileListId, arr.length - 1);
        } else {
            select(fileListId, Math.max(selectedIndex, 0));
        }
    }, [selectedIndex, fileListId, filesForId, select]);

    React.useEffect(() => {
        if (pendingSelect === null) return;
        const index = filesForId(pendingSelect.listId).findIndex((file) => file.path === pendingSelect.path);
        if (index !== -1) select(pendingSelect.listId, index);
        setPendingSelect(null);
    }, [pendingSelect, filesForId, select]);

    // Takes back the newest decision. The image returns to its old position and becomes the current one.
    async function undo() {
        const entry = history[history.length - 1] as HistoryEntry | undefined;
        if (entry === undefined || undoingRef.current) return;
        setHistory((prev) => prev.slice(0, -1));

        const { path } = entry.file;
        const inList = (files: File[]) => files.some((file) => file.path === path);
        const { unreviewedFiles, acceptedFiles } = latestRef.current;

        if (entry.kind === 'accept') {
            // gone from the accepted list in the meantime (taken back, removed, ...): nothing left to undo
            if (!inList(acceptedFiles)) return;
            setAcceptedFiles((files) => files.filter((file) => file.path !== path));
            setUnreviewedFiles((files) => insertAt(files, entry.index, entry.file));
            if (entry.marked) setMarkedPaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
            setPendingSelect({ listId: 'unreviewedFiles', path });
        } else if (entry.kind === 'unaccept') {
            const file = unreviewedFiles.find((file) => file.path === path);
            if (file === undefined) return;
            setUnreviewedFiles((files) => files.filter((file) => file.path !== path));
            setAcceptedFiles((files) => insertAt(files, entry.index, file));
            setPendingSelect({ listId: 'acceptedFiles', path });
        } else {
            // imported again in the meantime
            if (inList(unreviewedFiles) || inList(acceptedFiles)) return;
            if (entry.trashed) {
                undoingRef.current = true;
                try {
                    const result = await api.restoreTrashedFiles([path]);
                    if (!result.success) {
                        await message(
                            `${getBasename(path)} konnte nicht aus dem Papierkorb wiederhergestellt werden. ` +
                                'Vielleicht wurde der Papierkorb geleert oder am ursprünglichen Ort liegt inzwischen eine andere Datei.',
                            { title: 'Rückgängig nicht möglich', kind: 'error' },
                        );
                        return;
                    }
                } finally {
                    undoingRef.current = false;
                }
            }
            setUnreviewedFiles((files) => insertAt(files, entry.index, entry.file));
            setPendingSelect({ listId: 'unreviewedFiles', path });
        }
    }

    // Ctrl+Z, or Cmd+Z on macOS. useKey instead of useKeyPressEvent: macOS sends no keyup for Z while Cmd is held,
    // so a second Cmd+Z would go unnoticed.
    useKey(
        (e) => (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z',
        (e) => {
            // text fields keep their own undo
            if (e.target instanceof HTMLElement && e.target.closest('input, textarea, [role="dialog"]')) return;
            e.preventDefault();
            undo();
        },
        undefined,
        [undo],
    );

    function move(delta: number) {
        if (fileListId === null || selectedIndex === null) return;
        const arr = filesForId(fileListId);
        if (arr.length === 0) return;
        select(fileListId, Math.min(Math.max(selectedIndex + delta, 0), arr.length - 1));
    }

    useKeyPressEvent('ArrowDown', () => {
        if (onComparePage) return;
        move(1);
    });
    useKeyPressEvent('ArrowUp', () => {
        if (onComparePage) return;
        move(-1);
    });
    useKeyPressEvent('ArrowLeft', () => {
        if (onComparePage || selectedIndex === null) return;
        if (fileListId === 'unreviewedFiles') {
            rejectFile(selectedIndex);
        } else if (fileListId === 'acceptedFiles') {
            unacceptFile(filteredIndexToUnfiltered(selectedIndex));
        }
    });
    useKeyPressEvent('ArrowRight', () => {
        if (onComparePage) return;
        if (fileListId === 'unreviewedFiles') {
            acceptFile(selectedIndex);
        }
    });
    useKeyPressEvent(
        // shortcuts like ctrl + c must not tag (and accept) the image
        (e) => TAG_KEY_PATTERN.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey,
        (e) => {
            if (onComparePage || selectedIndex === null) return;
            if (fileListId === 'unreviewedFiles') {
                acceptFile(selectedIndex, e.key);
            } else if (fileListId === 'acceptedFiles') {
                tagFile('accepted', filteredIndexToUnfiltered(selectedIndex), e.key);
            }
        },
    );
    useKeyPressEvent(' ', (e) => {
        if (onComparePage || fileListId === null || selectedIndex === null || isControlFocused(e)) return;
        const file = filesForId(fileListId)[selectedIndex];
        if (!file) return;
        e.preventDefault();
        if (e.shiftKey) {
            markFromAnchor(fileListId, selectedIndex);
        } else {
            toggleMarked(file.path);
        }
    });

    useKeyPressEvent('Enter', (e) => {
        if (onComparePage || markedPaths.length === 0 || isControlFocused(e)) return;
        e.preventDefault();
        navigate('/image/compare');
    });

    const context: ImageRouteContextValue = {
        unreviewedFiles,
        filteredAcceptedFiles,
        fileTags,
        selectedTags,
        setSelectedTags,
        saveImageResult,
        saveDialogOpen,
        setSaveDialogOpen,
        deleteConfirmationOpen,
        setDeleteConfirmationOpen,
        importImages,
        saveImages,
        acceptAllFiles,
        unacceptFiles,
        clearUnreviewedImages,
        saveDeleteUnreviewedImages,
        moveFilesLeft,
        tagFile,
        filteredIndexToUnfiltered,
        select,
        markedPaths,
        markedFiles,
        markUpTo,
        clearMarked,
        acceptMarkedFile,
        rejectMarkedFiles,
        addMergedFile,
    };

    return (
        <>
            <Outlet context={context} />
            {draggingFiles && (
                <div className="fixed inset-0 z-[100] flex items-center justify-center pointer-events-none bg-background/80 border-4 border-dashed border-primary text-2xl">
                    Bilder hier ablegen
                </div>
            )}
        </>
    );
}
