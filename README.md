# @longstoryshort/vtt-sdk

> **Deprecated.** `@longstoryshort/vtt-sdk` and its iframe gameplay protocol remain available for existing integrations. For new integrations and migrations, use the [Character API over HTTP/SSE](https://longstoryshort.app/doc/developers/character-api/). You can still [embed the character sheet UI](https://longstoryshort.app/doc/developers/embedding/) without the SDK. This does not deprecate `@owlbear-rodeo/sdk`.

This repository contains the legacy iframe SDK and [Character API demo](bridges/character-api-demo/) code. The Character API demo does not use the iframe gameplay protocol.

## How it works

In the legacy integration, the sheet and your VTT run at different origins. The SDK exchanges gameplay messages over `window.postMessage`. Your code never reads the sheet's DOM, cookies, or auth token.

```
Your page (your origin)
  └── LSS sheet iframe (longstoryshort.app)
        └── postMessage ──→ your page
```

## Installation

```sh
npm install @longstoryshort/vtt-sdk
```

For Owlbear Rodeo, also install the peer dependency:

```sh
npm install @owlbear-rodeo/sdk
```

## Packages

| Import | Contents |
|--------|----------|
| `@longstoryshort/vtt-sdk` | Core: protocol types, `createBridgeSheetSource`, `createSheetClient`, `formatRollMessage`, `SHEET_IFRAME_SANDBOX` |
| `@longstoryshort/vtt-sdk/owlbear` | `OwlbearAdapter`, `ObrAdapter`, OBR bootstrap helpers |

## Legacy integration example

```ts
import { createBridgeSheetSource, SHEET_IFRAME_SANDBOX, formatRollMessage, rollVariant } from '@longstoryshort/vtt-sdk';

// Embed the sheet
const iframe = document.createElement('iframe');
iframe.src = 'https://longstoryshort.app/iframe/characters/list/';
iframe.setAttribute('sandbox', SHEET_IFRAME_SANDBOX);
iframe.setAttribute('allow', 'clipboard-write');
iframe.style.cssText = 'border:none;width:100%;height:100vh;display:block';
document.body.appendChild(iframe);

// Receive rolls
const source = createBridgeSheetSource({
    iframe,
    allowedOrigins: ['https://longstoryshort.app'],
});

source.onRoll((roll) => {
    // wire to your VTT — notification, chat, peer broadcast, etc.
    console.log(formatRollMessage(roll), rollVariant(roll));
});

// cleanup
source.dispose();
```

## Documentation

The full guides — sandbox requirements, protocol reference, utilities, and the annotated
bridge/`OwlbearAdapter` reference — live in the Long Story Short docs, not in this repo:

- [Character API quickstart](https://longstoryshort.app/doc/developers/character-api/) — recommended for new gameplay integrations.
- [SDK guide](https://longstoryshort.app/doc/developers/embedding/sdk-guide/) — reference for existing integrations.
- [Bridge guide](https://longstoryshort.app/doc/developers/embedding/bridge-guide/) — reference for existing extensions that use a static bridge page.

This repo keeps the code: the SDK source, the bridge template, and the deployed Owlbear
Rodeo reference bridge below.

## Reference bridge — Owlbear Rodeo (D&D 5e)

A deployable bridge for Owlbear Rodeo lives in [`bridges/dnd/`](bridges/dnd/). Deployed automatically to GitHub Pages on every push to `master`.

**Live manifest:** `https://bridge.longstoryshort.app/dnd/obr/manifest.json`

To install in OBR: Extensions → Add extension → paste the manifest URL above.

## Bridge template

[`bridges/_template/`](bridges/_template/) is a minimal copy-and-modify skeleton — iframe embed + `createBridgeSheetSource` + `TODO` comments for your VTT's APIs, ready to build with Vite.

## Protocol events

| Type | Status | Direction | Description |
|------|--------|-----------|-------------|
| `lss:roll` | ✅ stable | sheet → host | A roll result |
| `lss:manifest` | 🧪 reserved | sheet → host | Sheet capabilities at handshake |
| `lss:command` | 🧪 reserved | host → sheet | Inbound ops (adjust HP, toggle condition, …) |
| `dnd:health` | 🧪 reserved | sheet → host | HP after an adjust/set |
| `lss:group-selected` | 🧪 reserved | group-manager page → host | A group was created/picked — persist `groupId`/`code` |
| `lss:group-code` | 🧪 reserved | host → sheet | Offer a group to a specific player's sheet |
| `lss:group-leave` | 🧪 reserved | host → sheet | Remove that player from the group the host offered |
| `lss:group-status` | 🧪 reserved | sheet → host | Is this character currently a member of that group |

Reserved events are typed and wired end-to-end, but the bridge-side API is experimental. Subscribe via `source.onEvent` directly.

The prefix says **whose vocabulary the payload speaks**: `lss:` is the platform protocol,
shared by every sheet product we ship, and `dnd:` is reserved for payloads that only make
sense for the D&D 5e sheet — such as `dnd:health`, which carries 5e's own temp-HP model.
The system-agnostic route to the same numbers is `lss:manifest` + `lss:command`.

The `lss:group-*` events are "Level 2" — shared rights between players at a table,
without adopting the Vortex room hub. See
[docs/plans/level-2-groups.md](docs/plans/level-2-groups.md) for the full flow and why
there is no shared-metadata dependency like the Owlbear bridges use.

## License

MIT
