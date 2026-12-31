# Dynamic browser React + Tailwind Live App

A no-build PrimeThink Live App blank canvas using pinned React browser modules and Tailwind CSS. The React app renders only a Share button, so it imposes no predefined interface, content, entities, colors, or layout.

## Included wiring

- React and ReactDOM `19.2.8`
- HTM `3.1.1` for optional JSX-like templates without Babel
- PrimeThink's documented `@tailwindcss/browser@4.1.11` pin
- Class-based `dark:` variant and PrimeThink host-theme bridge
- An empty React root

## Page type

Deploy this complete `index.html` as a PrimeThink **HTML** page type. PrimeThink injects and initializes `window.pt`; do not bundle `primethink.js` or call `pt.init()`.

Replace the body of `App()` with your application. Keep CDN versions pinned, use Chat DB rather than `localStorage`, and clean up PrimeThink subscriptions from React effects.

## Sharing

`manifest.json` holds the rules PrimeThink enforces when the app is shared through a link. It deploys beside `index.html`, where PrimeThink reads it as `app/manifest.json`: upload it with the page. JSON has no comments, so this is what the starter's rules say:

| Part | What the starter sets |
|---|---|
| Roles | `manager`: the chat's owner and members, may invite clients. `client`: everyone the app is shared with, and the default role of a new link |
| AI | `llm.chat`, `llm.search` and `llm.media` are refused to anonymous visitors. Signed-in people use the AI where the link and the group allow it |
| Reading | Everyone on the link reads the chat, the documents and the app's data. The member list is not given to anonymous visitors |
| Writing data | Signed-in people add rows and change or delete the rows they added. The owner and the chat's members change any row. An anonymous visitor writes only in a chat of their own (a link in sub-chat mode) |
| Documents | Only the owner and the chat's members upload, save or delete documents |
| Sharing | Only the owner and managers invite people (`share.manage`) |
| Direct tool calls, notifications, renaming the chat | The owner and the chat's members |

Things to know before changing it:

- Set `name` to the app's name.
- `capabilities` is a whitelist that also applies to the owner: a capability that is not listed is refused for everyone.
- To let anonymous visitors use the AI, set `"llm.chat": true` (and `llm.search`, `llm.media` if the app uses them). To keep the AI for people with a PrimeThink account, use `{ "auth.type": { "_in": ["owner", "member", "registered"] } }`. `auth.type` is one of `owner`, `member`, `registered`, `guest`, `anonymous`; `auth.role` is `manager` or `client`.
- `data` has one entry, `*`, for every collection. Give a collection its own entry when it needs different rules; an entry replaces `*` for that collection, and an operation it leaves out is refused.
- The `tests` at the end record what the rules are meant to allow and refuse. Change them with the rules.
- A manifest that does not validate is not saved, and an app whose manifest is invalid refuses its data and gated actions until the file is fixed.
- The rules run on the server. Hiding a control in the page protects nothing.

`ShareButton` in `index.html` appears for the owner and for anyone whose role may invite, and calls `pt.share.openDialog()`. It renders nothing for visitors and where PrimeThink has no share dialog. Move or restyle it with the rest of the app; keep the two checks in its effect.

The **primethink-developer** skill has the details under "Sharing: manifest, roles and the Share button".

## Learn how to build Live Apps

This is an intentionally blank template — it ships wiring, not an app. To build
on it, use the **primethink-developer** skill: read `SKILL.md` in your installed
skills (in the PrimeThink sandbox: `/sandbox/skills/primethink-developer/SKILL.md`).
It covers the injected `pt` API, ChatDB persistence (granular entities,
seed-if-empty demo data), app-shell layout expectations, publishing, and the
live-page refresh flow.
