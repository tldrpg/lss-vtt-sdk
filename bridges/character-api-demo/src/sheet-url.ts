export function getSheetUrl() {
    const url = new URL(import.meta.env.VITE_SHEET_URL || 'https://longstoryshort.app');
    if (url.protocol !== 'https:') throw new Error('VITE_SHEET_URL должен быть HTTPS-адресом листа.');
    return url;
}
