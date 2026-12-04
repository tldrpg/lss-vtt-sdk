import { createMasterDemo } from './master';
import { getSheetUrl } from './sheet-url';
import './style.css';

const table = createMasterDemo(getSheetUrl().origin);
window.addEventListener('pagehide', table.stop);
window.addEventListener('pageshow', event => {
    if (event.persisted) void table.start();
});
void table.start();
