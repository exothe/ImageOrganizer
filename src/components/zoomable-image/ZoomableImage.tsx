import { imageSrc } from '../../api';
import { platform } from '@tauri-apps/plugin-os';
import React from 'react';
import { cn } from '../utils';

const MIN_SCALE = 1;
const MAX_SCALE = 10;

const IS_MACOS = platform() === 'macos';

// own compositing layer — without it WKWebView repaints on every pan step and leaves stale-pixel artifacts behind
// the image. Only on macOS: in WebView2 (Windows) the layer is rasterized in GPU tiles whose edges leave thin white
// stripes across the image at fractional display scaling (125%, 150%).
const LAYER_HINT: React.CSSProperties = IS_MACOS ? { willChange: 'transform' } : {};

// WebView2 shows the same tile seams on a CSS-scaled img, so outside macOS a zoomed image is drawn into a
// viewport-sized canvas instead (a single texture, no tiles). The img stays in layout, invisible, for measurements.
const USE_CANVAS_ZOOM = !IS_MACOS;

export interface ZoomTransform {
    scale: number;
    x: number;
    y: number;
}

export const initialTransform: ZoomTransform = { scale: 1, x: 0, y: 0 };

// per-image shift in unzoomed layout pixels, applied on top of the shared transform. Stored unzoomed so an
// alignment made at one zoom level stays aligned at every other (it is multiplied with the current scale).
export interface ImageOffset {
    x: number;
    y: number;
}

export const noOffset: ImageOffset = { x: 0, y: 0 };

// pointer travel below this counts as a click, not a drag (right click without drag still opens the context menu)
const DRAG_THRESHOLD = 3;

type DragState =
    | { mode: 'pan'; pointerX: number; pointerY: number; x: number; y: number }
    | { mode: 'offset'; pointerX: number; pointerY: number; x: number; y: number; moved: boolean };

interface ZoomableImageProps {
    path: string;
    // controlled mode: several images share one transform (e.g. comparison view)
    transform?: ZoomTransform;
    onTransformChange?: React.Dispatch<React.SetStateAction<ZoomTransform>>;
    // rendered on top of the image, in image space: children positioned in % follow zoom/pan
    overlay?: React.ReactNode;
    // enables right-drag to shift only this image (e.g. to line up faces across compared photos)
    offset?: ImageOffset;
    onOffsetChange?: (offset: ImageOffset) => void;
}

export function ZoomableImage({
    path,
    transform: controlledTransform,
    onTransformChange,
    overlay,
    offset = noOffset,
    onOffsetChange,
}: ZoomableImageProps) {
    const containerRef = React.useRef<HTMLDivElement>(null);
    const imgRef = React.useRef<HTMLImageElement>(null);
    const canvasRef = React.useRef<HTMLCanvasElement>(null);
    // layout box of the img element (the painted image, since max-width/max-height keep its ratio),
    // measured relative to the container so the overlay can mirror it exactly
    const [imgBox, setImgBox] = React.useState<{ left: number; top: number; width: number; height: number } | null>(
        null,
    );
    const [internalTransform, setInternalTransform] = React.useState<ZoomTransform>(initialTransform);
    const controlled = controlledTransform !== undefined && onTransformChange !== undefined;
    const transform = controlled ? controlledTransform : internalTransform;
    const setTransform = controlled ? onTransformChange : setInternalTransform;
    const transformRef = React.useRef(transform);
    transformRef.current = transform;
    const offsetRef = React.useRef(offset);
    offsetRef.current = offset;
    const gestureStartScale = React.useRef(1);
    const dragStart = React.useRef<DragState | null>(null);
    // set while re-dispatching a deferred context menu event, so our own contextmenu handler lets it through
    const allowContextMenu = React.useRef(false);
    const offsetEnabled = onOffsetChange !== undefined;

    React.useEffect(() => {
        if (!controlled) {
            setInternalTransform(initialTransform);
        }
    }, [path, controlled]);

    // keep the overlay box in sync with the img layout (load, window/grid resizes)
    const hasOverlay = overlay !== undefined;
    React.useLayoutEffect(() => {
        if (!hasOverlay) {
            return;
        }
        const img = imgRef.current;
        if (!img) {
            return;
        }
        const update = () => {
            setImgBox({ left: img.offsetLeft, top: img.offsetTop, width: img.offsetWidth, height: img.offsetHeight });
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(img);
        return () => observer.disconnect();
    }, [hasOverlay, path]);

    const zoomTo = React.useCallback(
        (targetScale: number, clientX: number, clientY: number) => {
            const container = containerRef.current;
            if (!container) {
                return;
            }
            const rect = container.getBoundingClientRect();
            setTransform((prev) => {
                const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, targetScale));
                if (scale === 1) {
                    return initialTransform;
                }
                // cursor position relative to container center (= transform origin)
                const cx = clientX - rect.left - rect.width / 2;
                const cy = clientY - rect.top - rect.height / 2;
                const ratio = scale / prev.scale;
                return { scale, x: cx - (cx - prev.x) * ratio, y: cy - (cy - prev.y) * ratio };
            });
        },
        [setTransform],
    );

    React.useEffect(() => {
        const container = containerRef.current;
        if (!container) {
            return;
        }

        // native listeners: React attaches wheel as passive, preventDefault would be ignored
        const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            // ctrlKey is set for pinch gestures translated to wheel events
            const sensitivity = event.ctrlKey ? 0.01 : 0.002;
            const factor = Math.exp(-event.deltaY * sensitivity);
            zoomTo(transformRef.current.scale * factor, event.clientX, event.clientY);
        };

        // WKWebView (macOS) delivers trackpad pinch as non-standard gesture events
        const onGestureStart = (event: Event) => {
            event.preventDefault();
            gestureStartScale.current = transformRef.current.scale;
        };
        const onGestureChange = (event: Event) => {
            event.preventDefault();
            const gesture = event as Event & { scale: number; clientX: number; clientY: number };
            zoomTo(gestureStartScale.current * gesture.scale, gesture.clientX, gesture.clientY);
        };

        container.addEventListener('wheel', onWheel, { passive: false });
        container.addEventListener('gesturestart', onGestureStart);
        container.addEventListener('gesturechange', onGestureChange);
        return () => {
            container.removeEventListener('wheel', onWheel);
            container.removeEventListener('gesturestart', onGestureStart);
            container.removeEventListener('gesturechange', onGestureChange);
        };
    }, [zoomTo]);

    const canvasZoom = USE_CANVAS_ZOOM && transform.scale > 1;

    const drawCanvas = React.useCallback(() => {
        const container = containerRef.current;
        const canvas = canvasRef.current;
        const img = imgRef.current;
        if (!container || !canvas || !img || !img.complete || img.naturalWidth === 0) {
            return;
        }
        const { scale } = transformRef.current;
        const x = transformRef.current.x + offsetRef.current.x * scale;
        const y = transformRef.current.y + offsetRef.current.y * scale;
        const dpr = window.devicePixelRatio || 1;
        const width = container.clientWidth;
        const height = container.clientHeight;
        const pixelWidth = Math.round(width * dpr);
        const pixelHeight = Math.round(height * dpr);
        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
            canvas.width = pixelWidth;
            canvas.height = pixelHeight;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, pixelWidth, pixelHeight);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        // same geometry as the css transform: scale around the img center, then translate
        const drawWidth = img.offsetWidth * scale;
        const drawHeight = img.offsetHeight * scale;
        const centerX = img.offsetLeft + img.offsetWidth / 2 + x;
        const centerY = img.offsetTop + img.offsetHeight / 2 + y;
        ctx.drawImage(img, centerX - drawWidth / 2, centerY - drawHeight / 2, drawWidth, drawHeight);
    }, []);

    React.useLayoutEffect(() => {
        if (canvasZoom) {
            drawCanvas();
        }
    }, [canvasZoom, transform, offset, path, drawCanvas]);

    React.useEffect(() => {
        const container = containerRef.current;
        if (!canvasZoom || !container) {
            return;
        }
        const observer = new ResizeObserver(drawCanvas);
        observer.observe(container);
        return () => observer.disconnect();
    }, [canvasZoom, drawCanvas]);

    const onPointerDown = (event: React.PointerEvent) => {
        // ctrl+click is the macOS secondary click
        const secondary = event.button === 2 || (IS_MACOS && event.button === 0 && event.ctrlKey);
        if (secondary) {
            if (!offsetEnabled) {
                return;
            }
            event.currentTarget.setPointerCapture(event.pointerId);
            dragStart.current = {
                mode: 'offset',
                pointerX: event.clientX,
                pointerY: event.clientY,
                x: offsetRef.current.x,
                y: offsetRef.current.y,
                moved: false,
            };
            return;
        }
        if (event.button !== 0 || transformRef.current.scale === 1) {
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        dragStart.current = {
            mode: 'pan',
            pointerX: event.clientX,
            pointerY: event.clientY,
            x: transformRef.current.x,
            y: transformRef.current.y,
        };
    };

    const onPointerMove = (event: React.PointerEvent) => {
        const start = dragStart.current;
        if (!start) {
            return;
        }
        const dx = event.clientX - start.pointerX;
        const dy = event.clientY - start.pointerY;
        if (start.mode === 'pan') {
            setTransform((prev) => ({ ...prev, x: start.x + dx, y: start.y + dy }));
            return;
        }
        if (!start.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) {
            return;
        }
        start.moved = true;
        const scale = transformRef.current.scale;
        onOffsetChange?.({ x: start.x + dx / scale, y: start.y + dy / scale });
    };

    const onPointerUp = (event: React.PointerEvent) => {
        const start = dragStart.current;
        dragStart.current = null;
        if (start?.mode === 'offset' && !start.moved && event.type === 'pointerup') {
            // plain right click: open the context menu we held back on pointerdown
            allowContextMenu.current = true;
            try {
                event.currentTarget.dispatchEvent(
                    new MouseEvent('contextmenu', {
                        bubbles: true,
                        cancelable: true,
                        button: 2,
                        clientX: event.clientX,
                        clientY: event.clientY,
                    }),
                );
            } finally {
                allowContextMenu.current = false;
            }
        }
    };

    // with offset dragging, a right press may become a drag: the native contextmenu event (fired on press on macOS,
    // on release on Windows) is always swallowed and re-dispatched on release if the pointer did not move
    const onContextMenu = (event: React.MouseEvent) => {
        if (!offsetEnabled || allowContextMenu.current) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
    };

    const translateX = transform.x + offset.x * transform.scale;
    const translateY = transform.y + offset.y * transform.scale;
    const cssTransform = `translate(${translateX}px, ${translateY}px) scale(${transform.scale})`;

    return (
        <div
            ref={containerRef}
            className={cn(
                'relative flex-1 h-full flex items-center justify-center overflow-hidden',
                transform.scale > 1 && 'cursor-grab',
            )}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onContextMenu={onContextMenu}
            onDoubleClick={() => setTransform(initialTransform)}
        >
            <img
                ref={imgRef}
                src={imageSrc(path)}
                draggable={false}
                onLoad={canvasZoom ? drawCanvas : undefined}
                style={{
                    visibility: canvasZoom ? 'hidden' : undefined,
                    maxHeight: '100%',
                    maxWidth: '100%',
                    objectFit: 'contain',
                    transform: cssTransform,
                    transformOrigin: 'center',
                    ...LAYER_HINT,
                }}
            />
            {canvasZoom && <canvas ref={canvasRef} className="absolute inset-0 w-full h-full pointer-events-none" />}
            {overlay !== undefined && imgBox !== null && (
                // mirrors the img box and transform, so overlay children position in % of the image
                <div
                    style={{
                        position: 'absolute',
                        left: imgBox.left,
                        top: imgBox.top,
                        width: imgBox.width,
                        height: imgBox.height,
                        transform: cssTransform,
                        transformOrigin: 'center',
                        ...LAYER_HINT,
                        pointerEvents: 'none',
                    }}
                >
                    {overlay}
                </div>
            )}
        </div>
    );
}
