---
name: LearnHarness
description: A clear learning workspace with the functional inks and course notation of orienteering.
colors:
  primary: "#942392"
  primary-on: "#ffffff"
  course: "#a626a4"
  course-ink: "#8b2089"
  course-surface: "#f8eaf7"
  open-yellow: "#ffd966"
  thicket-green: "#8dbf5a"
  contour-brown: "#b5651d"
  water-blue: "#2a7ab0"
  reading-ground: "#ffffff"
  forest-ink: "#1f2a1f"
  quiet-ground: "#f6f7f1"
  muted-ink: "#53614f"
  rule: "#d9ddd0"
  field-rule: "#899582"
  hover-ground: "#ecefe3"
  success: "#42692b"
  warning: "#765710"
  error: "#b33428"
  night-ground: "#142019"
  night-ink: "#e8eee2"
  night-quiet: "#1b2a20"
  night-muted: "#a8b7a1"
  night-rule: "#3b4c3b"
  night-primary: "#d778d4"
  night-primary-on: "#241326"
  night-course: "#e28cdd"
  night-course-ink: "#f0a9eb"
  night-course-surface: "#352338"
typography:
  title:
    fontFamily: "Barlow, Noto Sans SC, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "0em"
  body:
    fontFamily: "Barlow, Noto Sans SC, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.75
  interface:
    fontFamily: "Barlow, Noto Sans SC, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Barlow Condensed, Barlow, Noto Sans SC, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0.045em"
  metadata:
    fontFamily: "Barlow Condensed, Barlow, Noto Sans SC, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: 1.4
  caption:
    fontFamily: "Barlow Condensed, Barlow, Noto Sans SC, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.4
  map-number:
    fontFamily: "Barlow Condensed, Barlow, Noto Sans SC, sans-serif"
    fontSize: "15px"
    fontWeight: 700
  code:
    fontFamily: "JetBrains Mono, ui-monospace, monospace"
  optional-serif:
    fontFamily: "lh-cmu, serif"
    fontWeight: 700
rounded:
  sm: "0.25rem"
  md: "0.375rem"
  lg: "0.5rem"
  xl: "0.75rem"
spacing:
  unit: "0.25rem"
  related: "0.5rem"
  control: "0.75rem"
  group: "1rem"
  pane: "1.25rem"
  section: "1.5rem"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-on}"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.875rem"
    height: "2.25rem"
  button-secondary:
    backgroundColor: "{colors.reading-ground}"
    textColor: "{colors.forest-ink}"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.875rem"
    height: "2.25rem"
  field:
    backgroundColor: "{colors.reading-ground}"
    textColor: "{colors.forest-ink}"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.75rem"
  current-step:
    backgroundColor: "{colors.course-surface}"
    textColor: "{colors.course-ink}"
    rounded: "{rounded.sm}"
    padding: "0.1875rem 0.625rem"
  route-pane:
    backgroundColor: "{colors.reading-ground}"
    textColor: "{colors.forest-ink}"
    padding: "1.25rem 1.25rem 1.5rem"
    width: "25rem"
---

# Design System: LearnHarness

## Overview

**Creative North Star: "Orienteering / 越野识图"**

LearnHarness is a place to think for a long stretch. Its reading ground is white in daylight and deep forest in a dark room. A precise, compact interface lets explanations, questions and the learner's own reasoning take precedence. The map's functional inks establish a recognizable system without turning the controls into sporting equipment.

The signature notation is a purple course across knowledge terrain: numbered controls, explicit dependencies and a corresponding description table. Conventional buttons, fields, navigation and dialogs keep their familiar meanings. The LearnHarness name remains; the mark is a course circle with a northward bearing.

**Key Characteristics:**

- A white or deep forest reading ground with distinct text and interface voices.
- Purple for the active route, current learning step and primary action.
- Functional yellow, green, brown and blue for terrain and relevant states.
- Compact controls, restrained borders and a visible keyboard focus.
- A responsive route view backed by real session data.

## Colors

The palette follows functional map inks. CSS variables in `app/globals.css` are the runtime source; the light and dark values above document their shipped defaults. `.dark` switches the complete palette. User-selected appearance settings remain live overrides.

### Primary

Course purple traces learning dependencies and numbers the controls. Its darker action variant carries white text on light screens; the night action variant uses dark text. The current row uses a pale purple ground with a darker purple status label. This color must continue to identify the learner's position and the main action.

### Secondary

Open yellow marks open terrain and native text selection. Thicket green marks vegetation and supports visited-state check marks. Contour brown describes landform contours. Water blue describes water and supplies the visible keyboard focus. Error red is reserved for an actual error or destructive action.

### Neutral

White and night forest are reading grounds. A quiet, slightly green surface distinguishes supporting areas. Fine rules divide neighboring work areas and table rows. Muted text stays green-tinted and readable in both themes. Fields use a stronger border than passive separators.

**The Course Rule.** Purple means route, current position, selection connected to the route, or the primary action. Use explicit text and shape with color for state.

**The Honest State Rule.** A visited checkpoint records that the session reached it. It does not claim correctness, mastery, or completion of the learner's goal.

## Typography

**Text and titles:** Barlow, followed by Noto Sans SC for mixed Chinese/English text. **Labels and numbers:** Barlow Condensed, followed by Barlow and Noto Sans SC. **Code:** JetBrains Mono. Fonts are self-hosted by the app's `next/font` integration. There is no browser-time font stylesheet request.

The interface uses a rem-based ladder: 12, 13, 14, 16, 20, 24 and 30 CSS pixels at the default root size. Lesson prose reads at the 16px rung with 1.75 leading. Interface text uses the 14px rung. The shared top bar uses an 18px semibold session title, reduced to 16px on narrow screens. Compact metadata is 12–13px. Titles gain hierarchy through size and weight; label tracking stays modest.

Numeric status and tabular data use tabular numerals. Map numerals are 15 SVG units in a scalable viewBox. Preserve Noto Sans SC in every text stack so Chinese, pinyin and English can coexist. User-selected reading size, font and emphasis colors continue to apply through runtime variables; the optional legacy serif face remains available to appearance settings.

**The Reading Rule.** Keep explanations near 65–75 characters per line in the session's reading column. Do not apply that width cap to diagrams, tables or interactive artifacts.

## Layout

The shared top bar is 60px high, preserving the Electron traffic-light and window-control gutters and native drag/no-drag regions. It remains a single reusable component, with its sidebar toggle first.

The route pane is a normal adjacent work area. `--lh-panel-width` is 25rem, reduced to 22rem at 75rem viewport width. The pane is separated by one rule and has its own vertical scrolling. Its order is heading, current position, terrain map, checkpoint table and optional selected-node summary. Keep the map and table numbers identical.

The optional `.lh-session-layout` utility provides a flexible reading column and the route pane. Below 64rem viewport width, or 56rem of usable session width, it hides its direct route pane; the shell can reveal a `.lh-plan-sheet` with its own close, Esc and focus-restoration behavior. The usable-width container query also responds to whole-interface CSS zoom. Viewport-height utilities divide by `--lh-ui-scale` so scaling does not clip the bottom of the app. The existing full-plan popup remains available at any width. Route-pane content itself fits narrow touch screens. A long plan scrolls rather than shrinking its table text.

Use the 4px base rhythm. Tight controls belong together; 16–24px separates groups. The map is bounded by a subtle rule and small corners. The table is a flat list with row rules, not a stack of separate cards.

## Elevation & Depth

Ordinary work areas are flat. Ground, spacing and borders establish their relationship. The optional narrow-screen route sheet has one soft lateral shadow to distinguish the overlay from the session below. It is a real elevation state; ordinary route rows have no shadows.

Shared controls use a short 140ms color transition with an ease-out curve. Existing dock and dialog behavior stays intact. Reduced-motion mode removes the shared control transition and dock arrival animation in addition to the app's existing reduced-motion rules.

## Shapes

Use subtly curved corners: 4px for small labels, 6px for controls and the map, 8px for larger containers, and 12px for a larger presentation surface. Route circles are notation, with a double circle on the current checkpoint and dashed outlines on checkpoints ahead. All geometric marks are authored SVG, crisp at interface scaling. Text labels and check icons make their meaning redundant with color.

## Components

### Shared controls

`.lh-button` supplies the outlined secondary button. Add `.lh-button-primary` for the main action. `.lh-icon-button` is a quiet icon control with a full accessible label. Both have hover, disabled and visible focus states. Desktop controls have a 36px minimum height; coarse-pointer controls expand to at least 44px.

`.lh-field` is a reading-sized field with the stronger input rule. `.lh-phase-chip` displays the current learning step with the course surface and text colors. Existing Tailwind consumers inherit the new semantic palette and type ladder; choose these primitives when wiring revised shell surfaces.

### Brand and top bar

`LhMark` is an inline SVG with the purple control ring and a foreground northward bearing. It accepts SVG props and inherits theme variables. Place it beside the textual LearnHarness name when the surface has room. `TopBar` retains `drag`, `onMouseDown` and `children`, and adds an optional `className`. Native interactive descendants continue to carve out Electron's drag region automatically.

### Learning route

`PlanWindow` takes the full `messages` transcript. It derives the latest plan and the current/visited/ahead state using the existing core contract. It exposes `onOpen` for the full-plan popup and optional `onClose` for a shell-owned narrow-screen sheet. Selecting a map control or table label inspects its summary; it never changes the teacher's current node.

`RouteTerrain` is the reusable map renderer. It takes actual `nodes`, `edges`, `statusOf`, a localized `label`, optional `selectedNodeId`, `onNodeSelect`, and localized `statusLabels`. Dependencies determine the layers and numbering; branch edges remain visible. Dangling edges are ignored, and malformed cyclic nodes remain inspectable. The terrain is an illustrative map ground, not a measurement of knowledge or difficulty. Empty plans render no map. `PlanWindow` supplies the localized empty state.

`PlanMarginalia` and `planExists` retain their existing interfaces for old dock consumers. New session-shell integrations can show `PlanWindow` beside the reading column while retaining the full popup for detailed pan/zoom.

## Do's and Don'ts

### Do

- Do give the explanation and the learner's answer a clear reading measure.
- Do pair route color with numbered shapes and explicit state labels.
- Do keep the complete transcript as the source of route position.
- Do preserve full-plan access, keyboard controls, appearance overrides and Electron chrome behavior.
- Do verify both themes, English and Chinese, narrow screens and whole-interface scaling.

### Don't

- Don't turn a visited checkpoint into a claim of mastery or a score.
- Don't replace real branch dependencies with an invented linear course.
- Don't use map colors as arbitrary decoration on every control.
- Don't remove keyboard focus visibility.
- Don't put a decorative card around every route row or paragraph.
