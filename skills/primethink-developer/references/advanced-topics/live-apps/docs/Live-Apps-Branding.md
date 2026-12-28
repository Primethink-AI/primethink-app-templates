# Branding in Live Apps

## Overview

A group can set its brand once (name, logos, colors, fonts, corner radius) and every Live App in the group picks it up. PrimeThink writes the brand of the app's chat into the app's page (`app/index.html`) as it serves it, so an app that uses the brand values needs no code per customer and no rebuild when the brand changes.

The app does not fetch anything. The values are already in the page, in two forms. Only the entry page gets them: another HTML file in the app's folder, opened on its own, is served as it is, without the brand and without `pt`.

- **CSS variables** named `--brand-*`, for styling.
- **`pt.brand`**, a read-only JavaScript object, for text and for libraries that need values in code (charts, canvas).

## Where the Brand Is Set

Each field is resolved on its own, from the least to the most specific level:

```
PrimeThink default  →  group  →  workspace  →  chat
```

| Level | Set in | Applies to |
|---|---|---|
| PrimeThink default | Built in | Every field nobody has set |
| Group | **Admin → Branding** | Every Live App in the group |
| Workspace | The **Branding** tile in the workspace's Info tab | Live Apps in chats of that workspace |
| Chat | The **Branding** tile in the chat's Settings tab | That chat's Live App |

A level that leaves a field empty inherits it from the level above, so a workspace can change only the primary color and keep the group's name, logo and fonts. Changing the brand at any level needs the **Edit Group Variables** permission (Group Admins have it by default).

The brand is read when the page is served. After a change, an open app shows the new brand on its next reload.

## What an App Receives

### CSS variables

Injected near the start of `<head>`, ahead of the app's own styles, in a `<style id="pt-brand">` block, so the app's own CSS can use them. An app can also override one; a variable that changes in dark mode must then be overridden under `html.dark` as well, or the brand's dark value still applies there.

| Variable | Holds | Changes in dark mode |
|---|---|:---:|
| `--brand-primary` | Main brand color: primary buttons, links, highlights | Yes |
| `--brand-secondary` | Second brand color: headers, secondary elements | Yes |
| `--brand-accent` | Accent, used sparingly for emphasis | Yes |
| `--brand-on-primary`, `--brand-on-secondary`, `--brand-on-accent` | Black or white, whichever reads better as text on that color | Yes |
| `--brand-background`, `--brand-surface` | Page background; cards and panels | Yes |
| `--brand-text`, `--brand-text-muted` | Body text; secondary text | Yes |
| `--brand-border` | Borders and dividers | Yes |
| `--brand-success`, `--brand-warning`, `--brand-error`, `--brand-info` | Status colors. They are the same in both modes, so check that they read on the dark surface before using one as text | No |
| `--brand-chart-1` … `--brand-chart-N` | Chart series colors, in order. N is 1 to 12 (6 by default); in code, `pt.brand.chartPalette.length` | No |
| `--brand-font-heading`, `--brand-font-body` | Font family with a system fallback, ready for `font-family` | No |
| `--brand-radius` | Corner radius with its unit: `0px`, `4px`, `8px`, `12px` or `20px` | No |
| `--brand-logo` | Main logo as `url("…")`, for `background-image` | Yes |
| `--brand-icon` | Square mark as `url("…")`, for avatars and small spaces | No |
| `--brand-logo-mono` | Single-color logo as `url("…")`. Defined only when a brand has set one | No |

The brand fonts are Google Fonts families. PrimeThink adds the font links to the page itself: use the two font variables and do not load the fonts again.

### `pt.brand`

Defined together with `pt` at the end of `<head>`, and frozen. Scripts in `<body>`, module and deferred scripts, and `DOMContentLoaded` handlers can read it. An inline script in the app's own `<head>` runs before `pt` exists and cannot. Every brand field is on it, in camelCase:

| Property | Value |
|---|---|
| `name`, `shortName`, `tagline` | Text. Empty string when not set. `shortName` is for tight spaces |
| `websiteUrl` | URL, or empty string |
| `footerText`, `toneOfVoice` | Text, possibly several lines, or empty string |
| `logo`, `logoDark`, `icon` | Image URLs. Never empty: the PrimeThink logo and icon when no brand has set one |
| `logoMono` | Image URL, or empty string |
| `primaryColor`, `secondaryColor`, `accentColor`, `backgroundColor`, `surfaceColor`, `textColor`, `mutedTextColor`, `borderColor` | Light-mode colors, as `#RRGGBB` |
| The same eight with `Dark` appended (`primaryColorDark`, …) | Dark-mode colors |
| `successColor`, `warningColor`, `errorColor`, `infoColor` | Status colors |
| `chartPalette` | Array of `#RRGGBB` strings, in series order |
| `fontHeading`, `fontBody` | Font family names |
| `cornerRadius`, `cornerRadiusPx` | The choice (`none`, `small`, `medium`, `large`, `extra_large`) and its size as a number |
| `cssVar(name)` | The value of `--brand-<name>` for the mode the page is in now. `name` is the variable name without `--brand-`: `cssVar('primary')`, `cssVar('text-muted')`, `cssVar('chart-2')`. Returns an empty string for a variable that does not exist |

The color properties are fixed per mode. When code needs "the primary color as shown now", call `pt.brand.cssVar('primary')` rather than choosing between `primaryColor` and `primaryColorDark` yourself.

## Light and Dark Mode

When PrimeThink serves the page it adds the class `dark` or `light` to the app's `<html>` element, according to the user's theme. The `--brand-*` variables are declared on `:root` with the light values and again under `html.dark` with the dark ones, so anything styled with the variables follows the mode with no `dark:` variants and no code. This works in an app with no theme code at all, as in the example below.

If the app also changes that class itself, to follow a theme switch without a reload (the theme bootstrap in [Tailwind CSS v4 Setup](Live-Apps-Tailwind-v4.md)), the variables follow the class at once. Such code must leave the class PrimeThink set in place unless it has a newer signal.

How the dark values are chosen:

- A brand that sets a primary, secondary or accent color, or a logo, without a dark version of it gets the same value in dark mode.
- The same holds between levels: when a workspace or chat overrides one of those four without its dark version, its value is used in both modes, even if the group has set a dark version.
- Background, surface, text, muted text and border keep the PrimeThink dark defaults until the brand sets their dark versions, so a light background never ends up in dark mode.
- Status colors, the chart palette, fonts, radius, the icon and the single-color logo are the same in both modes.

## Logos and Images

The logo and icon values are public image URLs. Use them where they are; do not download them into the app.

- `--brand-logo` switches between the light-background and dark-background logo with the mode. In JavaScript, `pt.brand.logo` is always the light-background logo and `pt.brand.logoDark` the dark-background one.
- The logo can be any shape. As a background image it has no size of its own, so give its box a height and a width (for example 40px by 160px) with `background-size: contain` and `background-position: left center`; the logo is scaled to fit inside. The icon is meant to be square.
- Prefer `--brand-logo` to an `<img>`: an `<img>` needs code to choose between `pt.brand.logo` and `pt.brand.logoDark`.
- A brand manager uploads PNG, JPEG, WebP, GIF or SVG, up to 5 MB; bitmaps also up to 25 million pixels. Bitmaps are stored as uploaded, so transparency is kept; SVGs are cleaned of scripts and external references. An image field can instead hold an `http` or `https` URL of up to 2048 characters, without spaces, quotes, brackets or semicolons.

## When Nothing Is Set

An app in a group that has set no brand still receives every variable and a complete `pt.brand`, holding the PrimeThink defaults:

- Primary `#4A50C4`, secondary `#26284A`, accent `#B0447E`, with dark-mode values `#3FB6F0`, `#2EE0A5` and `#7B82F0`.
- Fonts Figtree (headings) and Geist (body); corner radius `large` (12px).
- The PrimeThink logo and icon.
- **No name.** `pt.brand.name`, `shortName`, `tagline`, `websiteUrl`, `footerText`, `toneOfVoice` and `logoMono` are empty strings, and `--brand-logo-mono` is not defined.

So an app never has to test whether branding exists, and nothing tells it whether a value is a default or was set by the group: in an unbranded group, an app that shows `--brand-logo` shows the PrimeThink logo. It only has to cope with the empty text fields: fall back to the app's own title, and leave out a tagline or footer that is empty.

## Example

A complete single-file Live App that shows the brand name, logo and colors, and follows light and dark mode:

```html
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Brand card</title>
  <style>
    body {
      margin: 0;
      padding: 24px;
      background: var(--brand-background);
      color: var(--brand-text);
      font-family: var(--brand-font-body);
    }
    .card {
      max-width: 480px;
      padding: 24px;
      background: var(--brand-surface);
      border: 1px solid var(--brand-border);
      border-radius: var(--brand-radius);
    }
    .logo {
      width: 160px;
      max-width: 100%;
      height: 40px;
      background: var(--brand-logo) left center / contain no-repeat;
    }
    h1 {
      margin: 16px 0 4px;
      font-family: var(--brand-font-heading);
    }
    .muted { color: var(--brand-text-muted); }
    .button {
      padding: 10px 16px;
      border: 0;
      border-radius: var(--brand-radius);
      background: var(--brand-primary);
      color: var(--brand-on-primary);
      font: inherit;
    }
    .swatches { display: flex; gap: 8px; margin: 16px 0; }
    .swatch {
      width: 32px;
      height: 32px;
      border-radius: var(--brand-radius);
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo" id="logo" role="img"></div>
    <h1 id="name"></h1>
    <p class="muted" id="tagline"></p>
    <div class="swatches">
      <div class="swatch" style="background: var(--brand-primary)"></div>
      <div class="swatch" style="background: var(--brand-secondary)"></div>
      <div class="swatch" style="background: var(--brand-accent)"></div>
    </div>
    <button class="button">Primary action</button>
  </div>

  <script>
    const brand = pt.brand;
    // No brand name is set by default: fall back to the app's own title.
    const name = brand.name || 'Brand card';
    document.getElementById('name').textContent = name;
    document.getElementById('logo').setAttribute('aria-label', name + ' logo');

    const tagline = document.getElementById('tagline');
    if (brand.tagline) tagline.textContent = brand.tagline;
    else tagline.remove();
  </script>
</body>
</html>
```

### With Tailwind

Use the variables as arbitrary values. They need no `dark:` partner:

```html
<button class="rounded-[var(--brand-radius)] bg-[var(--brand-primary)] px-4 py-2 text-[var(--brand-on-primary)]">Save</button>
<div role="img" aria-label="Logo" class="h-10 w-40 bg-[image:var(--brand-logo)] bg-contain bg-left bg-no-repeat"></div>
<h1 class="font-[family-name:var(--brand-font-heading)] text-[var(--brand-text)]">Title</h1>
```

Or, in Tailwind v4, name them once as theme tokens and use ordinary utilities (`bg-brand-primary`, `text-brand-on-primary`, `rounded-brand`):

```css
@theme inline {
  --color-brand-primary: var(--brand-primary);
  --color-brand-on-primary: var(--brand-on-primary);
  --radius-brand: var(--brand-radius);
  --font-brand-heading: var(--brand-font-heading);
}
```

### Charts

Pass the palette in code. It always has at least one color; with more series than colors, start again from the first:

```javascript
const palette = pt.brand.chartPalette;
const colors = values.map((_, i) => palette[i % palette.length]);
new Chart(ctx, { data: { datasets: [{ data: values, backgroundColor: colors }] } });
```

## What Not to Do

- **Do not hard-code brand colors, fonts or radius**, not even the defaults listed above. A hard-coded value is right for one group and wrong after the next brand change.
- **Do not copy the logo or icon into the app** (as a file, an inline SVG or a data URL). Reference `--brand-logo`, `--brand-icon` or the `pt.brand` URLs.
- **Do not hard-code the brand name** in headings, titles or footers. Read `pt.brand.name`, with the app's own title as the fallback.
- **Do not load the brand fonts yourself.** The page already links them.
- **Do not pick light or dark values in JavaScript.** Style with the variables, or read `pt.brand.cssVar(…)`.
- **Do not store brand values** in Chat DB or in the app's files. They are served fresh with every page load.

Outside PrimeThink (a local preview, a file opened from disk) there are no `--brand-*` variables and no `pt.brand`. Check the branding in the deployed app. If the app must stay readable outside, give `var()` a neutral system color as its fallback, such as `var(--brand-surface, Canvas)` and `var(--brand-text, CanvasText)`, not a brand color.

An app can still use colors of its own where the brand has no say, such as a category color the user picked. The rule is only that whatever stands for the brand comes from the brand.
