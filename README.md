# Balatro Advisor

A client-side strategic **Balatro** companion app, shop advisor, and **Monte Carlo** run simulator built with **TypeScript**, **Web Workers**, and vanilla HTML/CSS. Targets Steam `1.0.1o-FULL` (unmodded) and runs 100% in the browser—no backend, no accounts, and zero tracking.

**Play / Open Live App:** https://alejandroarielliliu-stack.github.io/balatro-advisor/ ([English](https://alejandroarielliliu-stack.github.io/balatro-advisor/?lang=en) · [Español](https://alejandroarielliliu-stack.github.io/balatro-advisor/?lang=es))

![Balatro Advisor English shop advisor recommending Sell Riff-Raff to Buy Abstract Joker](docs/screenshots/shop-advisor-en.png)
*Shop Advisor recommending a Joker swap with projected score, boss margin, and exit balance (`?lang=en`).*

![Balatro Advisor English blind select screen recommending Skip with Investment Tag against The Hook](docs/screenshots/blind-select-en.png)
*Blind Select evaluating an Investment Tag skip against The Hook using background Web Workers.*

## What It Does

Balatro Advisor guides decisions while you play without reading hidden game state or inventing future RNG—every recommendation is derived strictly from facts visible on screen.

- **Full run flow:** deck & stake setup (15 decks), blind selection with all 28 cataloged Boss Blinds, automatic cash out breakdown, shop shelf, and booster pack opening on a single responsive table (desktop & landscape mobile).
- **Play vs. Skip blind advisor:** evaluates whether to play a blind or skip it for its tag based on your economy and simulated survival against upcoming blinds, computed asynchronously in **Web Workers**.
- **Monte Carlo shop advisor:** the active policy (`utility-b2-dev` with fast Monte Carlo simulation) compares buying, selling, swapping Jokers, opening packs, rerolling, or holding for interest—factoring in your current deck and the Ante's Boss Blind.
- **Inventory & full deck editing:** manage Jokers (complete 150-Joker catalog searchable in English and Spanish), consumables, vouchers, booster packs (*Buffoon*, *Celestial*, *Arcana*), and real deck cards.
- **Bilingual UI (English / Spanish):** switch languages live from **Options** in the main menu, **Options → Settings** during a run, or via `?lang=en` / `?lang=es`.
- **Collection, Analysis & Archive:** browse Jokers/vouchers/packs/tags, test hypothetical scoring hands in a standalone simulator, undo/redo history, and export/import full JSON backups.
- **Safe local persistence:** saves live in `localStorage` with single-writer tab coordination (`Web Locks`). Browsing, previews, and hypothetical simulations never mutate your confirmed run.

## Core Principles

1. **Observed facts only:** never fabricates unseen draws, future RNG, or unopened booster pack contents. Missing values remain explicitly unknown.
2. **Zero backend or telemetry:** the GitHub Pages build is completely static and makes zero external network requests.
3. **Read-only consultation:** simulating hands or requesting advice never writes to your saved run; state and history update atomically only when you confirm an action.

## Run Locally

Requires **Node 24** (`>=24 <25`) and npm. Zero runtime dependencies.

```bash
npm ci
npm start
```

This compiles TypeScript and serves the app at `http://localhost:4173`.

> Note: localhost and GitHub Pages maintain separate `localStorage` origins. Move runs between them using **Export / Import JSON** in *Archive*.

## Checks & Build

```bash
# Typecheck + unit test suite (1,400+ tests)
npm run check

# Static build to out/ + subpath deployment E2E test
npm run test:site

# Playwright UI suites (examples)
npm run test:menu
npm run test:blind-screen
npm run test:game-shop
```

On Windows PowerShell, use `npm.cmd` if `npm` is blocked by execution policy.

## Repository Structure

- `src/` — Game state, Balatro `1.0.1o` rules engine, catalogs, persistence, `src/i18n/` localization, Monte Carlo advisor (`src/advisor/`), and UI (`src/ui/`).
- `web/` — HTML, stylesheets, and local assets (sprites, font, metadata).
- `tests/` — Unit and regression tests for rules, scoring, advisor policies, and localization.
- `tools/` — Static site builder (`build-static-site.mjs`), Playwright E2E suites, and evaluation scripts.
- `docs/` — Design specs, roadmap notes, and showcase screenshots (`docs/screenshots/`).

## Current Status & Limits

- Validated with unit tests, Playwright browser suites, and hundreds of automated full runs on *Blue Deck / White Stake* (roughly 67%–77% win rate across blind and development seed sets).
- Actively evolving: remaining work includes wiring the multi-round horizon into Arcana pack comparisons (including *Death*, *The Hanged Man*, and *Strength*) and refining edge cases across Jokers and Boss Blinds.

## Credits & Support

- **Balatro** is owned by LocalThunk. This project is an independent, fan-made companion tool.
- `m6x11` font by [Daniel Linssen](https://managore.itch.io/m6x11).
- If you find this tool useful and want to support development: [Ko-fi](https://ko-fi.com/orstedp5).
