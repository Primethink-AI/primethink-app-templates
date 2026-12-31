# Dynamic HTML + Tailwind + Flowbite Live App

A no-build PrimeThink Live App blank canvas with Tailwind CSS and Flowbite ready to use. Apart from a Share button, the page renders no predefined interface, content, entities, colors, or layout.

## Included wiring

- PrimeThink's documented `@tailwindcss/browser@4.1.11` pin
- Flowbite core `4.0.2` CSS and JavaScript
- Class-based `dark:` variant and PrimeThink host-theme bridge
- An empty `<main id="app">` entry point

## Use

1. Build your application inside `index.html`.
2. Add current Flowbite component markup only where needed.
3. Call `initFlowbite()` after dynamically inserting data-attribute components.
4. Deploy `index.html` as a PrimeThink **HTML** page.

PrimeThink injects and initializes `window.pt`; do not bundle `primethink.js`, add credentials, or call `pt.init()`. Keep CDN versions pinned, use Chat DB instead of `localStorage`, and keep deployed files flat.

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

The page has a Share button (`#pt-share`). It appears for the owner and for anyone whose role may invite, and calls `pt.share.openDialog()`. It stays hidden for visitors and where PrimeThink has no share dialog. Move or restyle it with the rest of the app; keep the two checks in its script.

The **primethink-developer** skill has the details under "Sharing: manifest, roles and the Share button".

## Learn how to build Live Apps

This is an intentionally blank template — it ships wiring, not an app. To build
on it, use the **primethink-developer** skill: read `SKILL.md` in your installed
skills (in the PrimeThink sandbox: `/sandbox/skills/primethink-developer/SKILL.md`).
It covers the injected `pt` API, ChatDB persistence (granular entities,
seed-if-empty demo data), app-shell layout expectations, publishing, and the
live-page refresh flow.
