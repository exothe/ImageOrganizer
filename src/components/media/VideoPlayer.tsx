import { convertFileSrc } from '@tauri-apps/api/core';
import React from 'react';

/** Basic video viewer: autoplays with sound once, no loop. Mount with `key={path}` so every file gets a fresh element. */
export function VideoPlayer({ path }: { path: string }) {
    const videoRef = React.useRef<HTMLVideoElement>(null);

    // src is set here instead of as a JSX prop: the cleanup strips it to free memory, and a re-run of this effect
    // (StrictMode runs effects twice in dev) must be able to put it back
    React.useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        video.src = convertFileSrc(path);
        video.play().catch((error: unknown) => {
            // only when the webview refuses autoplay with sound — fall back to muted playback rather than a frozen
            // frame. Other errors (e.g. AbortError because the cleanup below interrupted play) are expected.
            if (error instanceof DOMException && error.name === 'NotAllowedError') {
                video.muted = true;
                video.play().catch(console.error);
            }
        });
        return () => {
            // release the decoder and file handle right away instead of waiting for GC; otherwise memory
            // piles up when swiping quickly through large videos
            video.pause();
            video.removeAttribute('src');
            video.load();
        };
    }, [path]);

    return (
        <div className="relative flex-1 h-full flex items-center justify-center overflow-hidden">
            <video
                ref={videoRef}
                controls
                playsInline
                // native controls take keyboard focus on click, after which the arrow keys would seek and space
                // would toggle playback in addition to the app's accept/reject/mark shortcuts
                tabIndex={-1}
                onFocus={(e) => e.currentTarget.blur()}
                style={{ maxHeight: '100%', maxWidth: '100%', objectFit: 'contain' }}
            />
        </div>
    );
}
