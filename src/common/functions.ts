export function getBasename(path: string) {
    return path.split(/[\\/]/).pop();
}

export function getFileExtension(path: string): string | undefined {
    const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const base = path.substring(index + 1);
    if (base.lastIndexOf('.') != -1) {
        const extension = base.substring(base.lastIndexOf('.') + 1);
        if (extension !== '') {
            return extension;
        }
    }
}

export const IMAGE_EXTENSIONS = ['svg', 'png', 'jpeg', 'jpg', 'webp', 'gif', 'jxl'];
// only containers/codecs the system webview plays natively (H.264/HEVC in MP4/MOV)
export const VIDEO_EXTENSIONS = ['mp4', 'mov', 'm4v'];

export function isVideo(path: string): boolean {
    const extension = getFileExtension(path)?.toLowerCase();
    return extension !== undefined && VIDEO_EXTENSIONS.includes(extension);
}
