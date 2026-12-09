import { convertFileSrc } from '@tauri-apps/api/core';
import React from 'react';
import { isVideo } from '../../common/functions';

const previewStyle: React.CSSProperties = { maxHeight: '100%', maxWidth: '100%', objectFit: 'contain' };

/** Static preview: the image itself, or the first frame of a video (muted, never playing). */
export function MediaPreview({ path }: { path: string }) {
    if (isVideo(path)) {
        // the #t fragment makes WebKit decode and paint the first frame instead of a blank box
        return (
            <video src={`${convertFileSrc(path)}#t=0.001`} preload="metadata" muted playsInline style={previewStyle} />
        );
    }
    return <img src={convertFileSrc(path)} draggable={false} style={previewStyle} />;
}
