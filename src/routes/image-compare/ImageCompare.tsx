import { Button, Spinner } from '@radix-ui/themes';
import { ArrowLeft, ArrowRight, Layers, Move, Tag, Undo2, Users, X } from 'lucide-react';
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { api, imageSrc } from '../../api';
import { getBasename } from '../../common/functions';
import { ButtonGroup } from '../../components/button/ButtonGroup';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/popover/Popover';
import { cn } from '../../components/utils';
import { useSettingsContext } from '../../components/settings/SettingsContext';
import {
    ImageOffset,
    initialTransform,
    noOffset,
    ZoomableImage,
    ZoomTransform,
} from '../../components/zoomable-image/ZoomableImage';
import { DetectFacesResult, FaceMergeError } from '../../model/model';
import { MarkedFile, TAG_KEY_PATTERN, useImageRoute } from '../image/ImageRoute';
import { FaceBoxOverlay } from './FaceBoxOverlay';
import { ImageContextMenu } from '../../components/image-context-menu/ImageContextMenu';

// 'jpeg' → flat photo back into the review flow; 'ora' → layered GIMP project, opened externally
type MergeOutput = 'jpeg' | 'ora';

type MergeState =
    | { phase: 'off' }
    | { phase: 'detecting' }
    | { phase: 'selecting'; result: DetectFacesResult; selections: Record<number, string> }
    | { phase: 'merging'; result: DetectFacesResult; selections: Record<number, string>; output: MergeOutput }
    | { phase: 'error'; message: string };

function errorMessage(error: unknown): string {
    const message = (error as FaceMergeError)?.message;
    return typeof message === 'string' ? message : String(error);
}

// Asks for a tag key and reports it. Escape or a click outside cancels.
function AcceptWithTagButton({ onTag }: { onTag: (tag: string) => void }) {
    const [open, setOpen] = React.useState(false);

    // Reacts to the release of the key: accepting the last image leaves this view, and a key that is still held down
    // would then trigger the tag shortcut on the next image.
    function onKeyUp(event: React.KeyboardEvent) {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const tag = event.key.toLowerCase();
        if (!TAG_KEY_PATTERN.test(tag)) return;
        setOpen(false);
        onTag(tag);
    }

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button
                    variant="outline"
                    color="green"
                    className="-ml-px"
                    title="Bild mit Tag akzeptieren"
                    aria-label="Bild mit Tag akzeptieren"
                >
                    <Tag size={16} />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto text-center text-sm" side="top" onKeyUp={onKeyUp}>
                <div className="font-medium">Welcher Tag?</div>
                <div>Taste drücken (a–z, 0–9)</div>
            </PopoverContent>
        </Popover>
    );
}

// Lists the images marked for rejection. A click on one brings it back into the comparison.
function RejectedImagesButton({
    files,
    disabled,
    onRecover,
}: {
    files: MarkedFile[];
    disabled: boolean;
    onRecover: (path: string) => void;
}) {
    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button variant="outline" color="red" disabled={disabled} title="Abgelehnte Bilder wiederherstellen">
                    <Undo2 size={16} />
                    Abgelehnt ({files.length})
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto" align="start">
                <div className="pb-2 text-sm">Zum Wiederherstellen anklicken</div>
                <div className="grid grid-cols-3 gap-2 max-h-[60vh] overflow-y-auto">
                    {files.map(({ file }) => (
                        <button
                            key={file.path}
                            className="w-32 flex flex-col items-center gap-1 rounded border p-1 hover:bg-gray-300"
                            title={`${getBasename(file.path)} wiederherstellen`}
                            onClick={() => onRecover(file.path)}
                        >
                            <img src={imageSrc(file.path)} alt="" draggable={false} className="h-24 object-contain" />
                            <span className="w-full truncate text-xs">{getBasename(file.path)}</span>
                        </button>
                    ))}
                </div>
            </PopoverContent>
        </Popover>
    );
}

export function ImageCompare() {
    const { markedFiles, acceptMarkedFile, rejectMarkedFiles, addMergedFile } = useImageRoute();
    const { settings } = useSettingsContext();
    const navigate = useNavigate();
    // one transform for all images: zooming/panning one zooms/pans them all
    const [transform, setTransform] = React.useState<ZoomTransform>(initialTransform);
    // per-image shift on top of the shared transform (right-drag), to line up subjects that sit at different spots
    const [offsets, setOffsets] = React.useState<Record<string, ImageOffset>>({});
    const [merge, setMerge] = React.useState<MergeState>({ phase: 'off' });
    // only hidden from the grid; the rejection is carried out when leaving this view
    const [rejectedPaths, setRejectedPaths] = React.useState<string[]>([]);
    const [leaving, setLeaving] = React.useState(false);

    React.useEffect(() => {
        if (markedFiles.length === 0) {
            navigate('/image/view', { replace: true });
        }
    }, [markedFiles, navigate]);

    if (markedFiles.length === 0) {
        return null;
    }

    const visibleFiles = markedFiles.filter(({ file }) => !rejectedPaths.includes(file.path));
    const rejectedFiles = markedFiles.filter(({ file }) => rejectedPaths.includes(file.path));
    const columns = Math.ceil(Math.sqrt(visibleFiles.length));
    const mergeMode = merge.phase === 'selecting' || merge.phase === 'merging';
    const hasOffsets = visibleFiles.some(({ file }) => {
        const offset = offsets[file.path];
        return offset !== undefined && (offset.x !== 0 || offset.y !== 0);
    });

    async function leave() {
        setLeaving(true);
        try {
            await rejectMarkedFiles(rejectedPaths);
            navigate('/image/view');
        } finally {
            setLeaving(false);
        }
    }

    async function startDetection() {
        setMerge({ phase: 'detecting' });
        try {
            const result = await api.detectMergeFaces(visibleFiles.map((m) => m.file.path));
            // preselect the sharpest detection per person; the user only overrides the bad ones
            const selections: Record<number, string> = {};
            const bestScore: Record<number, number> = {};
            for (const face of result.faces) {
                if (bestScore[face.person_id] === undefined || face.score > bestScore[face.person_id]) {
                    bestScore[face.person_id] = face.score;
                    selections[face.person_id] = face.photo_path;
                }
            }
            setMerge({ phase: 'selecting', result, selections });
        } catch (error) {
            setMerge({ phase: 'error', message: errorMessage(error) });
        }
    }

    function selectFace(personId: number, photoPath: string) {
        setMerge((prev) =>
            prev.phase === 'selecting' ? { ...prev, selections: { ...prev.selections, [personId]: photoPath } } : prev,
        );
    }

    async function runMerge(output: MergeOutput) {
        if (merge.phase !== 'selecting') {
            return;
        }
        const { result, selections } = merge;
        setMerge({ phase: 'merging', result, selections, output });
        try {
            if (output === 'jpeg') {
                const { output_path } = await api.mergeFaces(result.session_id, selections);
                addMergedFile(output_path);
            } else {
                // layered project for manual adjustment; open it in the external editor right away
                const { output_path } = await api.mergeFacesOra(result.session_id, selections);
                await api.openFileWith(output_path, settings.externalImageEditor || undefined);
            }
            setMerge({ phase: 'off' });
        } catch (error) {
            setMerge({ phase: 'error', message: errorMessage(error) });
        }
    }

    const selectedPhotoCount = mergeMode ? new Set(Object.values(merge.selections)).size : 0;

    return (
        <div className="fixed inset-0 z-50 flex flex-col p-4">
            <div className="flex justify-between items-center pb-4">
                <div className="flex items-center gap-2">
                    {merge.phase === 'off' && visibleFiles.length >= 2 && (
                        <Button variant="outline" onClick={startDetection}>
                            <Users size={16} />
                            Gesichter kombinieren
                        </Button>
                    )}
                    {merge.phase === 'detecting' && (
                        <span className="flex items-center gap-2 text-sm">
                            <Spinner /> Gesichter werden erkannt…
                        </span>
                    )}
                    {rejectedFiles.length > 0 && (
                        <RejectedImagesButton
                            files={rejectedFiles}
                            // a recovered photo would be missing from the running merge session
                            disabled={leaving || mergeMode || merge.phase === 'detecting'}
                            onRecover={(path) => setRejectedPaths((prev) => prev.filter((p) => p !== path))}
                        />
                    )}
                </div>
                <h1 className="text-xl">Bildvergleich ({visibleFiles.length})</h1>
                <div className="flex items-center gap-2">
                    {hasOffsets && (
                        <Button
                            variant="outline"
                            title="Mit Rechtsklick verschobene Bilder wieder ausrichten"
                            onClick={() => setOffsets({})}
                        >
                            <Move size={16} />
                            Versatz zurücksetzen
                        </Button>
                    )}
                    <Button variant="ghost" disabled={leaving} onClick={leave}>
                        <X />
                    </Button>
                </div>
            </div>
            {visibleFiles.length === 0 && (
                <div className="flex-1 flex flex-col items-center justify-center gap-4">
                    <span>Alle Bilder sind bewertet. Abgelehnte Bilder können noch wiederhergestellt werden.</span>
                    <Button disabled={leaving} onClick={leave}>
                        Fertig
                    </Button>
                </div>
            )}
            <div
                className={cn('flex-1 min-h-0 grid gap-2 auto-rows-fr', visibleFiles.length === 0 && 'hidden')}
                style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
            >
                {visibleFiles.map(({ file, list }) => {
                    const photo = mergeMode ? merge.result.photos.find((p) => p.path === file.path) : undefined;
                    return (
                        <div
                            key={file.path}
                            className="group relative flex flex-col min-h-0 border rounded-lg overflow-hidden"
                        >
                            <ImageContextMenu path={file.path}>
                                <div className="flex-1 min-h-0 flex">
                                    <ZoomableImage
                                        path={file.path}
                                        transform={transform}
                                        onTransformChange={setTransform}
                                        offset={offsets[file.path] ?? noOffset}
                                        onOffsetChange={(offset) =>
                                            setOffsets((prev) => ({ ...prev, [file.path]: offset }))
                                        }
                                        overlay={
                                            mergeMode && photo ? (
                                                <FaceBoxOverlay
                                                    faces={merge.result.faces.filter((f) => f.photo_path === file.path)}
                                                    photoSize={photo}
                                                    selections={merge.selections}
                                                    scale={transform.scale}
                                                    onSelectFace={(face) => selectFace(face.person_id, face.photo_path)}
                                                />
                                            ) : undefined
                                        }
                                    />
                                </div>
                            </ImageContextMenu>
                            {/* deciding a photo would drop it from the grid and invalidate the merge session */}
                            {!mergeMode && (
                                // also visible on keyboard focus and while the tag popover is open
                                <div className="absolute inset-x-0 bottom-2 flex justify-center pointer-events-none opacity-0 transition-opacity group-hover:opacity-100 has-[:focus-visible]:opacity-100 has-[[data-state=open]]:opacity-100">
                                    <div className="flex flex-wrap justify-center gap-2 p-1 rounded-md bg-popover shadow-md pointer-events-auto">
                                        <Button
                                            variant="outline"
                                            color="red"
                                            title={
                                                list === 'unreviewed' ? 'Bild ablehnen' : 'Bild zurück zu unbewertet'
                                            }
                                            disabled={leaving}
                                            onClick={() => setRejectedPaths((prev) => [...prev, file.path])}
                                        >
                                            <ArrowLeft size={16} />
                                            {list === 'unreviewed' ? 'Ablehnen' : 'Zurücknehmen'}
                                        </Button>
                                        {list === 'unreviewed' && (
                                            <ButtonGroup>
                                                <Button
                                                    variant="outline"
                                                    color="green"
                                                    title="Bild akzeptieren"
                                                    onClick={() => acceptMarkedFile(file.path)}
                                                >
                                                    Akzeptieren
                                                    <ArrowRight size={16} />
                                                </Button>
                                                <AcceptWithTagButton
                                                    onTag={(tag) => acceptMarkedFile(file.path, tag)}
                                                />
                                            </ButtonGroup>
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
            {mergeMode && (
                <div className="flex justify-center items-center gap-4 pt-4">
                    <span className="text-sm">
                        {merge.phase === 'merging' ? (
                            <span className="flex items-center gap-2">
                                <Spinner />
                                {merge.output === 'ora' ? 'GIMP-Projekt wird erstellt…' : 'Foto wird zusammengeführt…'}
                            </span>
                        ) : (
                            `Gesichter aus ${selectedPhotoCount} ${selectedPhotoCount === 1 ? 'Foto' : 'Fotos'} ausgewählt`
                        )}
                    </span>
                    <Button
                        variant="soft"
                        color="gray"
                        disabled={merge.phase === 'merging'}
                        onClick={() => setMerge({ phase: 'off' })}
                    >
                        Abbrechen
                    </Button>
                    <Button
                        variant="outline"
                        disabled={merge.phase === 'merging' || selectedPhotoCount < 2}
                        title={
                            selectedPhotoCount < 2
                                ? 'Gesichter aus mindestens 2 verschiedenen Fotos auswählen'
                                : 'Ebenen-Projekt (.ora) zur manuellen Nachbearbeitung erstellen und öffnen'
                        }
                        onClick={() => runMerge('ora')}
                    >
                        <Layers size={16} />
                        Als Ebenen-Projekt
                    </Button>
                    <Button
                        disabled={merge.phase === 'merging' || selectedPhotoCount < 2}
                        title={
                            selectedPhotoCount < 2
                                ? 'Gesichter aus mindestens 2 verschiedenen Fotos auswählen'
                                : undefined
                        }
                        onClick={() => runMerge('jpeg')}
                    >
                        Zusammenführen
                    </Button>
                </div>
            )}
            {merge.phase === 'error' && (
                <div className="flex justify-center items-center gap-4 pt-4">
                    <span className="text-sm text-red-600">{merge.message}</span>
                    <Button variant="soft" color="gray" onClick={() => setMerge({ phase: 'off' })}>
                        Schließen
                    </Button>
                    <Button onClick={startDetection}>Erneut versuchen</Button>
                </div>
            )}
        </div>
    );
}
