---
name: unslop
description: Improve Studio's visual hierarchy, workflow copy, and interface consistency without changing its capabilities or trust boundaries. Use for product-wide design reviews and screen redesigns.
---

# Unslop Studio

Studio-specific adaptation of [Unslop](https://github.com/heydamir/unslop) by
Damir Sokolovsky ([@heydamir](https://github.com/heydamir)), licensed
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). This adaptation
replaces the generic workflow with Studio's design and verification criteria.

## Audit the workflow

Render the sign-in gate and the Sources, Choose imagery, and Review & publish
screens on desktop and phone. Use local fixtures for empty and populated states.
Note concrete problems: unclear next actions, competing accents, mismatched
spacing, repeated instructions, weak contrast, and evidence buried below controls.
For a small request, audit and change only the affected surface.

## Set the direction

- Product: a workbench for turning imagery holdings into reviewed STAC records.
- Character: precise, restrained, readable.
- World: a field survey desk, with paper-like surfaces and teal ink.
- Visual focus: actual imagery previews and geographic footprints. Never substitute
  a decorative image for evidence or imply a footprint shows imagery pixels.
- Signature: numbered workflow stops aligned with the workspace content.

## Work through the layers

1. Align edges and group controls on a 4 px spacing rhythm.
2. Use neutral Calcite surfaces and one accent for the current stage and primary
   actions. Keep status colors semantic. Measure rendered action text at 4.5:1
   contrast or better in light and dark modes, after theme transitions settle.
3. Keep Calcite icons where they help identify actions; drop decorative duplicates.
4. Name screens and actions after their outcome. Move secondary explanations
   behind contextual controls, but keep permissions, failures, and write consent visible.
5. Use a clear title, field, and supporting-text hierarchy.
6. Give forms and long filenames room; collapse secondary columns on phones.
7. Check focus, empty states, status announcements, and error recovery.
   Explain what blocks the next step, not only how many records are ready.
   Keep verified account names readable and label the actual Calcite control,
   not just its host element.
8. Let previews and spatial evidence carry the visual detail when available.
9. Add motion only if it clarifies a state change, and honor reduced motion.

## Verify

Use the existing Playwright fixtures. Check keyboard focus, small layouts, dark
mode and forced colors, source selection, extraction progress and cancellation,
item review, and the boundary between download and publish. Preserve IDs and
backend contracts. A design change is not consent to publish, deploy, or modify
Geoportal.
