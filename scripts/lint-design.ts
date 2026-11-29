/**
 * Design contract gate. Three passes, one exit code:
 *
 * 1. `spec`  — DESIGN.md against the DESIGN.md format (@google/design.md).
 * 2. `drift` — DESIGN.md tokens against `src/styles.css`: every color must be
 *    declared in `:root` (same value) and `.dark` (any value) and mapped in
 *    `@theme`; every elevation must be an `--elevation-*` in both themes
 *    mapped as `--shadow-*`; every typography `letterSpacing` must be a
 *    `--tracking-*` and the body applies the working size's tracking; every
 *    radius must be a `--radius-*` (a literal, or the shadcn form
 *    `calc(var(--radius) * k)` resolved against `:root --radius`); nothing may
 *    exist in the CSS that the contract does not know about. Colors compare
 *    by their sRGB value, so DESIGN.md and the CSS may both use `oklch()`.
 * 3. `code`  — `src/**` against the tokens: no hex literals, no arbitrary
 *    colors, shadows, font sizes, control sizes or radii outside the scale,
 *    and every explicit Tabler icon size exactly 16px (`size-4`), seen by
 *    the names the file imports from `~icons/tabler/*` (CIN-100 round 3):
 *    the tag reader walks the whole file text, so `size-N`, `w-N`, `h-N`
 *    and `-[Npx]` on any attribute line or branch of a conditional
 *    `className` are seen, and the `[&_svg…]:size-N` line pass covers the
 *    same selectors with `w-N`/`h-N`. A `color-mix()` or shadow whose only
 *    colors are `var(--token)` references to DESIGN.md colors is
 *    token-derived and allowed.
 *
 * Findings print as `severity\t[rule]\tlocation\tmessage`. Warnings fail the
 * gate like errors so the contract cannot rot silently. Escape hatch for a
 * single line: put `design-lint: allow <rule> — <reason>` in a comment on the
 * same or the previous line; the reason is required.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import type {
  DesignSystemState,
  ResolvedDimension,
} from "@google/design.md/linter"
import { lint } from "@google/design.md/linter"
import {
  arbitraryColor,
  arbitraryPropertyColor,
  ICON_EXACT_PX,
  iconSizeMessage,
  iconSizeViolations,
  inlineStyleColor,
  inlineStyleSpans,
  lineAllows,
  svgScopedSizeSteps,
  tokenDerived,
} from "./lint-design-rules"

const ROOT = process.cwd()
const DESIGN_FILE = "DESIGN.md"
const CSS_FILE = "src/styles.css"
const SRC_DIR = "src"
const CONTROL_MAX_PX = 64
const ROOT_FONT_PX = 16

// CSS custom properties that are plumbing, not design tokens.
const CSS_PLUMBING_VARS = new Set(["--radius"])
// Radii that Tailwind ships and the CSS does not need to redeclare.
const IMPLICIT_RADII = new Set(["full"])
const CODE_LINT_SKIP = new Set([CSS_FILE, "src/routeTree.gen.ts"])

type Severity = "error" | "warning" | "info"
interface Finding {
  severity: Severity
  rule: string
  where: string
  message: string
}

const findings: Finding[] = []
const report = (f: Finding) => findings.push(f)

// ---------------------------------------------------------------- 1. spec

const designSource = readFileSync(join(ROOT, DESIGN_FILE), "utf8")
const spec = lint(designSource)
for (const f of spec.findings) {
  report({
    severity: f.severity,
    rule: f.rule ?? "spec",
    where: f.path ? `${DESIGN_FILE} ${f.path}` : DESIGN_FILE,
    message: f.message,
  })
}
const design: DesignSystemState = spec.designSystem

// `elevation` is a Cinzel extension: the DESIGN.md spec has no shadow token
// type, so the linter keeps the block under `unknownKeyValues`. Each entry is
// the light box-shadow; the dark value lives only in `.dark`, like colors.
const elevation = new Map<string, string>()
const rawElevation = design.unknownKeyValues?.elevation
if (rawElevation && typeof rawElevation === "object") {
  for (const [name, value] of Object.entries(rawElevation)) {
    if (typeof value === "string") elevation.set(name, value)
    else
      report({
        severity: "error",
        rule: "elevation-value",
        where: `${DESIGN_FILE} elevation.${name}`,
        message: "Elevation must be a CSS box-shadow string.",
      })
  }
}

// ------------------------------------------------------------- 2. drift

const toPx = (d: ResolvedDimension): number =>
  d.unit === "rem" ? d.value * ROOT_FONT_PX : d.value
const lengthPx = (value: string, unit: string) =>
  unit === "rem" ? Number(value) * ROOT_FONT_PX : Number(value)

// Comments are stripped first so a declaration that only survives inside
// `/* … */` cannot satisfy the contract.
const css = readFileSync(join(ROOT, CSS_FILE), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
)
// The typography token the `body` element applies (`@layer base`).
const BODY_TYPOGRAPHY = "body"

function cssBlock(selector: string): Map<string, string> {
  const escaped = selector.replace(/[.\\]/g, "\\$&")
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  const vars = new Map<string, string>()
  if (!match) {
    report({
      severity: "error",
      rule: "css-block-missing",
      where: CSS_FILE,
      message: `Block \`${selector} { … }\` not found.`,
    })
    return vars
  }
  // Declarations may wrap (Biome breaks long shadows), so scan the block.
  for (const m of match[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    vars.set(m[1], m[2].replace(/\s+/g, " ").trim())
  }
  return vars
}

const rootVars = cssBlock(":root")
const darkVars = cssBlock(".dark")
const themeVars = cssBlock("@theme inline")

// Resolve the CSS values with the DESIGN.md parser itself (same oklch/hex to
// sRGB conversion), so both sides compare as the same `#rrggbb[aa]`.
const cssColorHex = (() => {
  const entries = [...rootVars].filter(
    ([name, value]) =>
      !CSS_PLUMBING_VARS.has(name) &&
      !name.startsWith("--elevation-") &&
      !value.includes("var("),
  )
  const doc = `---\nname: css\ncolors:\n${entries
    .map(([name, value]) => `  ${name.slice(2)}: "${value}"`)
    .join("\n")}\n---\n`
  const resolved = new Map<string, string>()
  for (const [name, color] of lint(doc).designSystem.colors) {
    resolved.set(`--${name}`, color.hex.toLowerCase())
  }
  return resolved
})()

for (const [name, color] of design.colors) {
  const cssVar = `--${name}`
  const light = rootVars.get(cssVar)
  if (light === undefined) {
    report({
      severity: "error",
      rule: "drift-color-missing",
      where: `${CSS_FILE} :root`,
      message: `Token colors.${name} has no \`${cssVar}\` in :root.`,
    })
  } else if (cssColorHex.get(cssVar) !== color.hex.toLowerCase()) {
    report({
      severity: "error",
      rule: "drift-color-value",
      where: `${CSS_FILE} :root ${cssVar}`,
      message: `Value ${light} differs from DESIGN.md colors.${name} (${color.hex}).`,
    })
  }
  if (!darkVars.has(cssVar)) {
    report({
      severity: "error",
      rule: "drift-color-missing",
      where: `${CSS_FILE} .dark`,
      message: `Token colors.${name} has no \`${cssVar}\` in .dark.`,
    })
  }
  const themeValue = themeVars.get(`--color-${name}`)
  if (themeValue !== `var(${cssVar})`) {
    report({
      severity: "error",
      rule: "drift-theme-mapping",
      where: `${CSS_FILE} @theme`,
      message: `Expected \`--color-${name}: var(${cssVar});\` so Tailwind emits the utilities for colors.${name}.`,
    })
  }
}

const normalizeShadow = (v: string) =>
  v.trim().toLowerCase().replace(/\s+/g, " ")

for (const [name, shadow] of elevation) {
  const cssVar = `--elevation-${name}`
  const light = rootVars.get(cssVar)
  if (light === undefined) {
    report({
      severity: "error",
      rule: "drift-elevation-missing",
      where: `${CSS_FILE} :root`,
      message: `Token elevation.${name} has no \`${cssVar}\` in :root.`,
    })
  } else if (normalizeShadow(light) !== normalizeShadow(shadow)) {
    report({
      severity: "error",
      rule: "drift-elevation-value",
      where: `${CSS_FILE} :root ${cssVar}`,
      message: `Value ${light} differs from DESIGN.md elevation.${name} (${shadow}).`,
    })
  }
  if (!darkVars.has(cssVar)) {
    report({
      severity: "error",
      rule: "drift-elevation-missing",
      where: `${CSS_FILE} .dark`,
      message: `Token elevation.${name} has no \`${cssVar}\` in .dark.`,
    })
  }
  const themeValue = themeVars.get(`--shadow-${name}`)
  if (themeValue !== `var(${cssVar})`) {
    report({
      severity: "error",
      rule: "drift-theme-mapping",
      where: `${CSS_FILE} @theme`,
      message: `Expected \`--shadow-${name}: var(${cssVar});\` so Tailwind emits \`shadow-${name}\` for elevation.${name}.`,
    })
  }
}
for (const cssVar of themeVars.keys()) {
  const m = cssVar.match(/^--shadow-([\w-]+)$/)
  if (m && !elevation.has(m[1])) {
    report({
      severity: "error",
      rule: "drift-elevation-unknown",
      where: `${CSS_FILE} @theme ${cssVar}`,
      message: `CSS declares a shadow the contract does not know. Add elevation.${m[1]} to DESIGN.md or remove it.`,
    })
  }
}

for (const scope of [
  { name: ":root", vars: rootVars },
  { name: ".dark", vars: darkVars },
]) {
  for (const cssVar of scope.vars.keys()) {
    if (CSS_PLUMBING_VARS.has(cssVar)) continue
    const elevationName = cssVar.match(/^--elevation-([\w-]+)$/)?.[1]
    if (elevationName !== undefined) {
      if (!elevation.has(elevationName)) {
        report({
          severity: "error",
          rule: "drift-elevation-unknown",
          where: `${CSS_FILE} ${scope.name} ${cssVar}`,
          message: `CSS declares a shadow the contract does not know. Add elevation.${elevationName} to DESIGN.md or remove it.`,
        })
      }
      continue
    }
    if (!design.colors.has(cssVar.slice(2))) {
      report({
        severity: "error",
        rule: "drift-color-unknown",
        where: `${CSS_FILE} ${scope.name} ${cssVar}`,
        message: `CSS declares a color the contract does not know. Add colors.${cssVar.slice(2)} to DESIGN.md or remove it.`,
      })
    }
  }
}

// `--radius` in :root is the base the shadcn scale multiplies.
const radiusBasePx = (() => {
  const m = rootVars.get("--radius")?.match(/^(\d*\.?\d+)(px|rem)$/)
  return m ? lengthPx(m[1], m[2]) : null
})()
// A literal (`6px`, `0.375rem`), `var(--radius)` or
// `calc(var(--radius) * k)`, in px; null when it is none of those.
function radiusPx(value: string): number | null {
  const literal = value.match(/^(\d*\.?\d+)(px|rem)$/)
  if (literal) return lengthPx(literal[1], literal[2])
  if (radiusBasePx === null) return null
  if (value === "var(--radius)") return radiusBasePx
  const scaled = value.match(/^calc\(var\(--radius\)\s*\*\s*(\d*\.?\d+)\)$/)
  return scaled ? radiusBasePx * Number(scaled[1]) : null
}

for (const [name, dim] of design.rounded) {
  if (IMPLICIT_RADII.has(name)) continue
  const themeValue = themeVars.get(`--radius-${name}`)
  const expected = `${dim.value}${dim.unit}`
  const themePx = themeValue === undefined ? null : radiusPx(themeValue)
  if (themeValue === undefined) {
    report({
      severity: "error",
      rule: "drift-radius-missing",
      where: `${CSS_FILE} @theme`,
      message: `Token rounded.${name} has no \`--radius-${name}\`.`,
    })
  } else if (themePx === null || Math.abs(themePx - toPx(dim)) > 0.01) {
    report({
      severity: "error",
      rule: "drift-radius-value",
      where: `${CSS_FILE} @theme --radius-${name}`,
      message: `Value ${themeValue} differs from DESIGN.md rounded.${name} (${expected}).`,
    })
  }
}
const trackingOf = (t: { letterSpacing?: ResolvedDimension | undefined }) =>
  t.letterSpacing ? `${t.letterSpacing.value}${t.letterSpacing.unit}` : null

for (const [name, typo] of design.typography) {
  const expected = trackingOf(typo)
  const cssVar = `--tracking-${name}`
  const themeValue = themeVars.get(cssVar)
  if (expected === null) continue
  if (themeValue === undefined) {
    report({
      severity: "error",
      rule: "drift-tracking-missing",
      where: `${CSS_FILE} @theme`,
      message: `Token typography.${name}.letterSpacing has no \`${cssVar}\` so Tailwind cannot emit \`tracking-${name}\`.`,
    })
  } else if (themeValue !== expected) {
    report({
      severity: "error",
      rule: "drift-tracking-value",
      where: `${CSS_FILE} @theme ${cssVar}`,
      message: `Value ${themeValue} differs from DESIGN.md typography.${name}.letterSpacing (${expected}).`,
    })
  }
}
for (const cssVar of themeVars.keys()) {
  const m = cssVar.match(/^--tracking-([\w-]+)$/)
  if (!m) continue
  const typo = design.typography.get(m[1])
  if (!typo || trackingOf(typo) === null) {
    report({
      severity: "error",
      rule: "drift-tracking-unknown",
      where: `${CSS_FILE} @theme ${cssVar}`,
      message: `CSS declares a tracking the contract does not know. Add letterSpacing to typography.${m[1]} in DESIGN.md or remove it.`,
    })
  }
}
{
  // `body` inherits the working size to every element, so its tracking must
  // be the token's, applied through the generated utility.
  const bodyTypo = design.typography.get(BODY_TYPOGRAPHY)
  const bodyBlock = css.match(/(?:^|\n)\s*body\s*\{([^}]*)\}/)
  if (bodyTypo && trackingOf(bodyTypo) !== null) {
    const utility = `tracking-${BODY_TYPOGRAPHY}`
    const applied = new RegExp(`@apply[^;]*\\b${utility}\\b`).test(
      bodyBlock?.[1] ?? "",
    )
    if (!applied) {
      report({
        severity: "error",
        rule: "drift-body-tracking",
        where: `${CSS_FILE} body`,
        message: `Expected \`body { @apply … ${utility}; }\` so the working size carries typography.${BODY_TYPOGRAPHY}.letterSpacing.`,
      })
    }
  }
}

for (const cssVar of themeVars.keys()) {
  const m = cssVar.match(/^--radius-([\w-]+)$/)
  if (m && !design.rounded.has(m[1])) {
    report({
      severity: "error",
      rule: "drift-radius-unknown",
      where: `${CSS_FILE} @theme ${cssVar}`,
      message: `CSS declares a radius the contract does not know. Add rounded.${m[1]} to DESIGN.md or remove it.`,
    })
  }
}

// -------------------------------------------------------------- 3. code

const fontSizes = new Set<number>()
for (const t of design.typography.values()) {
  if (t.fontSize) fontSizes.add(toPx(t.fontSize))
}
const controlSizes = new Set<number>()
for (const comp of design.components.values()) {
  for (const key of ["height", "size"]) {
    const v = comp.properties.get(key)
    if (typeof v === "object" && v !== null && "unit" in v) {
      controlSizes.add(toPx(v))
    }
  }
}
const radii = new Set<number>()
for (const r of design.rounded.values()) radii.add(toPx(r))

const fmt = (set: Set<number>) =>
  [...set]
    .sort((a, b) => a - b)
    .map((n) => `${n}px`)
    .join(", ")

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(tsx?|css)$/.test(entry) && !/\.test\./.test(entry))
      out.push(full)
  }
  return out
}

// The color tokens a `var(--…)` in an arbitrary value may name.
const colorTokens: ReadonlySet<string> = new Set(design.colors.keys())

interface CodeRule {
  name: string
  pattern: RegExp
  check: (
    m: RegExpExecArray,
    ctx: { style: Array<[number, number]> },
  ) => string | null
}

const codeRules: CodeRule[] = [
  {
    name: "raw-color",
    pattern: /(?<![\w&])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g,
    check: (m) =>
      `Hex literal ${m[0]}. Use a token utility (bg-*, text-*, fill-*, stroke-*) or add the color to DESIGN.md.`,
  },
  {
    name: "arbitrary-color",
    // Every color utility with an arbitrary value (`bg-[…]`) or Tailwind
    // v4's variable shorthand (`bg-(--x)`); shadows have their own rule.
    // Lengths and keywords pass, colors must be DESIGN.md tokens.
    pattern:
      /(?<![\w-])(?:bg|text|border(?:-[trblxyse])?|ring|ring-offset|fill|stroke|outline|from|via|to|accent|caret|decoration|divide|placeholder)-(?:\[[^\s"'`]*|\((?:[a-z-]+:)?--[^\s"'`)]*\)?)/gi,
    check: (m) => {
      const color = arbitraryColor(m[0], colorTokens)
      return color === null
        ? null
        : `Arbitrary color \`${m[0]}\` (\`${color}\`). Colors come from DESIGN.md tokens only (\`var(--token)\`, \`color-mix()\` of tokens).`
    },
  },
  {
    name: "arbitrary-property-color",
    // A Tailwind arbitrary property (`[color:red]`, `[--x:var(--y)]`). An
    // arbitrary variant (`[img:first-child]:…`) is followed by `:` and is a
    // selector, so it does not match.
    pattern:
      /(?<![\w&>)\]-])\[(--[\w-]+|-?[a-z][a-z-]*):([^\]\s"'`]+)\](?=[\s"'`!]|$)/gi,
    check: (m) => {
      const color = arbitraryPropertyColor(m[1], m[2], colorTokens)
      return color === null
        ? null
        : `Arbitrary property \`${m[0]}\` (\`${color}\`). Colors come from DESIGN.md tokens only.`
    },
  },
  {
    name: "inline-style-color",
    // A color entry of a JSX `style={{ … }}` object with a string literal
    // value (`color: "red"`, `borderColor: "var(--x)"`, `"--accent": "red"`),
    // only inside the span of the `style` attribute.
    pattern:
      /(?<![\w-])([a-zA-Z-]+|"--[\w-]+"|'--[\w-]+')\s*:\s*(["'`])([^"'`]*)\2/g,
    check: (m, ctx) => {
      const inside = ctx.style.some(
        ([from, to]) => m.index >= from && m.index < to,
      )
      if (!inside) return null
      const color = inlineStyleColor(m[1], m[3], colorTokens)
      return color === null
        ? null
        : `Inline style \`${m[1]}: ${m[2]}${m[3]}${m[2]}\` (\`${color}\`). Use a token utility or \`var(--token)\` from DESIGN.md.`
    },
  },
  {
    name: "arbitrary-shadow",
    pattern: /\b(?:inset-)?shadow-\[[^\s"'`]*/g,
    check: (m) =>
      tokenDerived(m[0], colorTokens)
        ? null
        : `Arbitrary shadow \`${m[0]}\`. Use the Tailwind scale (shadow-sm/md/lg), an elevation token (${[...elevation.keys()].map((n) => `shadow-${n}`).join(", ") || "none defined"}) or a token color (\`var(--border)\`).`,
  },
  {
    name: "arbitrary-font-size",
    pattern: /\btext-\[(\d*\.?\d+)(px|rem)\]/g,
    check: (m) => {
      const px = lengthPx(m[1], m[2])
      return fontSizes.has(px)
        ? null
        : `Font size ${px}px is not in the typography scale (${fmt(fontSizes)}). Add a typography token or use one of them.`
    },
  },
  {
    name: "arbitrary-control-size",
    pattern: /\b(?:h|size|min-h)-\[(\d*\.?\d+)(px|rem)\]/g,
    check: (m) => {
      const px = lengthPx(m[1], m[2])
      if (px > CONTROL_MAX_PX || controlSizes.has(px)) return null
      return `Control size ${px}px is not a component height (${fmt(controlSizes)}). Use the Tailwind scale (h-7, size-7…) or add a component to DESIGN.md.`
    },
  },
  {
    name: "arbitrary-radius",
    pattern: /\brounded(?:-[a-z]{1,2})?-\[(\d*\.?\d+)(px|rem)\]/g,
    check: (m) => {
      const px = lengthPx(m[1], m[2])
      return radii.has(px)
        ? null
        : `Radius ${px}px is not in the rounded scale (${fmt(radii)}).`
    },
  },
]

for (const file of walk(join(ROOT, SRC_DIR))) {
  const rel = relative(ROOT, file)
  if (CODE_LINT_SKIP.has(rel)) continue
  const source = readFileSync(file, "utf8")
  const lines = source.split("\n")
  // A `.ts` file only answers to the icon rules below: a query on a Tabler
  // import, and a `[&_svg]` size in a class string.
  const fileRules = rel.endsWith(".ts") ? [] : codeRules
  const styleSpans = rel.endsWith(".tsx")
    ? inlineStyleSpans(lines)
    : lines.map(() => [])
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const prev = i > 0 ? lines[i - 1] : ""
    for (const rule of fileRules) {
      if (lineAllows(rule.name, line, prev)) continue
      rule.pattern.lastIndex = 0
      let m: RegExpExecArray | null = rule.pattern.exec(line)
      while (m) {
        const message = rule.check(m, {
          style: styleSpans[i],
        })
        if (message) {
          report({
            severity: "error",
            rule: rule.name,
            where: `${rel}:${i + 1}`,
            message,
          })
        }
        m = rule.pattern.exec(line)
      }
    }
    // The svg-scoped icon sizes of the line (`[&_svg…]:size-N`, `w-N`,
    // `h-N` and the shadcn `:not(…)` form): every one sizes the icons inside
    // the control, so every one must be 16px (CIN-100 round 3).
    for (const size of svgScopedSizeSteps(line)) {
      if (size.px !== ICON_EXACT_PX) {
        report({
          severity: "error",
          rule: "icon-size",
          where: `${rel}:${i + 1}`,
          message: iconSizeMessage(size),
        })
      }
    }
  }
  // The explicit sizes of the icons the file imports, read from the parsed
  // file: a class, a `width`/`height` prop or a `style` size on the tag, and
  // an import query other than `?raw` (which a `.ts` file can carry too).
  if (/\.tsx?$/.test(rel)) {
    for (const v of iconSizeViolations(source, rel)) {
      report({
        severity: "error",
        rule: "icon-size",
        where: `${rel}:${v.line}`,
        message: iconSizeMessage(v),
      })
    }
  }
}

// -------------------------------------------------------------- output

const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 }
findings.sort((a, b) => order[a.severity] - order[b.severity])
for (const f of findings) {
  console.log(`${f.severity}\t[${f.rule}]\t${f.where}\t${f.message}`)
}
const count = (s: Severity) => findings.filter((f) => f.severity === s).length
const errors = count("error")
const warnings = count("warning")
console.log(
  `design contract: ${errors} error(s), ${warnings} warning(s), ${count("info")} info — ${design.colors.size} colors, ${elevation.size} elevations, ${[...design.typography.values()].filter((t) => t.letterSpacing).length} trackings, ${design.components.size} components checked against ${CSS_FILE} and ${SRC_DIR}/`,
)
if (errors > 0 || warnings > 0) process.exit(1)
