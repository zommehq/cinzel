import type { LabelColor } from "@/lib/issue-fields"

/**
 * Chip classes for the eight named label colors. The list itself lives in
 * `src/lib/issue-fields.ts` with the rest of the issue domain; this module
 * re-exports it so the badge and its tests keep one import.
 */
export { isLabelColor, type LabelColor, labelColors } from "@/lib/issue-fields"

/**
 * Chip classes per color, spelled out so Tailwind sees every utility: the
 * saturated `label-*` token for the text and the same token at 15% for the
 * fill (see the `label-chip-*` rows in DESIGN.md).
 */
export const labelColorClass: Record<LabelColor, string> = {
  blue: "bg-label-blue/15 text-label-blue",
  gray: "bg-label-gray/15 text-label-gray",
  green: "bg-label-green/15 text-label-green",
  orange: "bg-label-orange/15 text-label-orange",
  pink: "bg-label-pink/15 text-label-pink",
  purple: "bg-label-purple/15 text-label-purple",
  red: "bg-label-red/15 text-label-red",
  yellow: "bg-label-yellow/15 text-label-yellow",
}

/** Solid dot for pickers and rows where the chip itself would be too loud. */
export const labelDotClass: Record<LabelColor, string> = {
  blue: "bg-label-blue",
  gray: "bg-label-gray",
  green: "bg-label-green",
  orange: "bg-label-orange",
  pink: "bg-label-pink",
  purple: "bg-label-purple",
  red: "bg-label-red",
  yellow: "bg-label-yellow",
}
