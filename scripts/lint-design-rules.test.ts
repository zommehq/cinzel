import { describe, expect, test } from "vitest"
import {
  arbitraryColor,
  arbitraryPropertyColor,
  ICON_EXACT_PX,
  iconSizeMessage,
  iconSizeViolations,
  inlineStyleColor,
  inlineStyleSpans,
  lineAllows,
  literalColor,
  svgScopedSizeSteps,
  tablerIconNames,
  tokenDerived,
} from "./lint-design-rules"

/** A stand-in for the DESIGN.md color names the lint passes in. */
const TOKENS = new Set([
  "border",
  "foreground",
  "primary",
  "ring",
  "secondary",
  "sidebar-accent",
  "sidebar-border",
])

describe("literalColor", () => {
  test.each([
    ["rgb(0_0_0)", "rgb("],
    ["RGBA(0,0,0,0.5)", "RGBA("],
    ["hsl(0_0%_0%)", "hsl("],
    ["HSLA(0,0%,0%,1)", "HSLA("],
    ["hwb(0_0%_0%)", "hwb("],
    ["lab(50%_0_0)", "lab("],
    ["lch(50%_0_0)", "lch("],
    ["oklab(0.5_0_0)", "oklab("],
    ["OKLCH(0.5_0.1_10)", "OKLCH("],
    ["color(display-p3_1_0_0)", "color("],
    ["device-cmyk(0_0_0_1)", "device-cmyk("],
    ["Device-CMYK(0 0 0 1)", "Device-CMYK("],
    ["light-dark(_,_)", "light-dark("],
  ])("finds the color function in %s, in any case", (text, found) => {
    expect(literalColor(text)).toBe(found)
  })

  test("finds hex and named colors", () => {
    expect(literalColor("0_0_0_1px_#fff")).toBe("#fff")
    expect(literalColor("red")).toBe("red")
  })

  test.each([
    ["Canvas", "canvas"],
    ["AccentColor", "accentcolor"],
    ["0_0_0_1px_CanvasText", "canvastext"],
  ])("finds the CSS system color %s", (text, found) => {
    expect(literalColor(text)).toBe(found)
  })

  test.each(["transparent", "0_0_0_1px_currentColor", "url(/a/red.svg)"])(
    "does not take %s for a literal color",
    (text) => {
      expect(literalColor(text)).toBeNull()
    },
  )

  test("does not take color-mix or lengths for a color", () => {
    expect(literalColor("color-mix(in_oklch,_,_5%)")).toBeNull()
    expect(literalColor("9px")).toBeNull()
    expect(literalColor("inherit")).toBeNull()
  })
})

describe("tokenDerived", () => {
  test("accepts the two values the preset ships", () => {
    expect(
      tokenDerived(
        "bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]",
        TOKENS,
        "color-mix(",
      ),
    ).toBe(true)
    expect(
      tokenDerived("shadow-[0_0_0_1px_var(--sidebar-border)]", TOKENS),
    ).toBe(true)
    expect(
      tokenDerived("hover:shadow-[0_0_0_1px_var(--sidebar-accent)]", TOKENS),
    ).toBe(true)
  })

  test("accepts the @theme alias of a token", () => {
    expect(tokenDerived("shadow-[0_0_0_1px_var(--color-ring)]", TOKENS)).toBe(
      true,
    )
  })

  // Mutation captured: any `var(--…)` used to count as a token.
  test.each([
    "bg-[var(--color-red-500)]",
    "shadow-[0_0_0_1px_var(--color-red-500)]",
    "bg-[color-mix(in_oklch,var(--secondary),var(--brand-hot))]",
  ])("rejects a variable that is not a DESIGN.md color: %s", (value) => {
    expect(tokenDerived(value, TOKENS)).toBe(false)
  })

  // Mutation captured: `\b` before the function name never fires after `_`
  // (a space in Tailwind arbitrary values), so these passed as token-only.
  test.each([
    "shadow-[0_0_0_1px_var(--border),0_1px_2px_rgb(0_0_0/0.4)]",
    "shadow-[0_1px_2px_oklch(0.2_0_0),0_0_0_1px_var(--border)]",
    "shadow-[0_0_0_1px_var(--border),0_1px_2px_hsl(0_0%_0%)]",
    "shadow-[0_0_0_1px_var(--border),0_1px_2px_device-cmyk(0_0_0_1)]",
    "shadow-[0_0_0_1px_var(--border),0_1px_2px_OKLCH(0.2_0_0)]",
  ])("rejects a color function after `_`: %s", (value) => {
    expect(tokenDerived(value, TOKENS)).toBe(false)
  })

  test("rejects a color function inside color-mix", () => {
    expect(
      tokenDerived(
        "bg-[color-mix(in_oklch,var(--secondary),_rgb(255_0_0))]",
        TOKENS,
        "color-mix(",
      ),
    ).toBe(false)
  })

  test.each([
    "bg-[color-mix(in_oklch,var(--secondary),white_20%)]",
    "shadow-[0_0_0_1px_var(--border),0_1px_2px_black]",
    "shadow-[0_0_0_1px_var(--border),0_1px_2px_Canvas]",
  ])("rejects a named color: %s", (value) => {
    expect(
      tokenDerived(
        value,
        TOKENS,
        value.startsWith("bg") ? "color-mix(" : undefined,
      ),
    ).toBe(false)
  })

  test.each([
    "bg-[color-mix(in_oklch,var(--primary),transparent)]",
    "shadow-[0_0_0_1px_currentColor,0_0_0_2px_var(--ring)]",
  ])("accepts transparent and currentColor next to a token: %s", (value) => {
    expect(
      tokenDerived(
        value,
        TOKENS,
        value.startsWith("bg") ? "color-mix(" : undefined,
      ),
    ).toBe(true)
  })

  // Mutation captured: the fallback of `var()` was dropped before the check.
  test.each([
    "shadow-[0_0_0_1px_var(--border,red)]",
    "shadow-[0_0_0_1px_var(--border,rgb(255_0_0))]",
    "shadow-[0_0_0_1px_var(--border,var(--brand-hot))]",
    "shadow-[0_0_0_1px_Var(--brand-hot)]",
  ])(
    "rejects a color in a var() fallback or a variable in any case: %s",
    (value) => {
      expect(tokenDerived(value, TOKENS)).toBe(false)
    },
  )

  test("rejects hex and values without a token", () => {
    expect(
      tokenDerived("shadow-[0_0_0_1px_#fff,0_0_0_2px_var(--ring)]", TOKENS),
    ).toBe(false)
    expect(tokenDerived("shadow-[0_1px_2px_0]", TOKENS)).toBe(false)
  })

  test("requires the function when one is given", () => {
    expect(tokenDerived("bg-[var(--primary)]", TOKENS, "color-mix(")).toBe(
      false,
    )
  })
})

describe("arbitraryColor", () => {
  test.each([
    ["bg-[red]", "red"],
    ["text-[RGB(1_2_3)]", "RGB("],
    ["border-[oklch(0.5_0.1_10)]", "oklch("],
    ["bg-[device-cmyk(0_0_0_1)]", "device-cmyk("],
    ["text-[light-dark(var(--foreground),var(--secondary))]", "light-dark("],
    ["bg-[#fff]", "#fff"],
    ["bg-[var(--color-red-500)]", "var(--color-red-500)"],
    ["bg-[color-mix(in_oklch,var(--secondary),_white)]", "white"],
    ["bg-[var(--primary,red)]", "red"],
    ["bg-[var(--primary,rgb(1_2_3))]", "rgb("],
    ["bg-[var(--primary,var(--zzz))]", "var(--zzz)"],
    ["bg-[Var(--zzz)]", "var(--zzz)"],
    ["bg-[VAR(--zzz)]", "var(--zzz)"],
    ["bg-(--anything)", "var(--anything)"],
    ["text-(color:--zzz)", "var(--zzz)"],
    ["bg-[Canvas]", "canvas"],
    ["bg-[color:red]", "red"],
    // Without a type hint Tailwind reads a variable as a color here; a width
    // is written `border-[length:var(--w)]`.
    ["border-[var(--w)]", "var(--w)"],
    // Review finding: `image:`/`url:` hints skipped the check; a gradient
    // carries colors.
    ["bg-[image:linear-gradient(red,var(--primary))]", "red"],
    ["bg-[image:var(--zzz)]", "var(--zzz)"],
    ["bg-[url:var(--zzz)]", "var(--zzz)"],
    ["bg-(image:--zzz)", "var(--zzz)"],
  ])("reports %s", (value, found) => {
    expect(arbitraryColor(value, TOKENS)).toBe(found)
  })

  test.each([
    "text-[9px]",
    "text-[0.8rem]",
    "ring-[3px]",
    "fill-[inherit]",
    "stroke-[1.5]",
    "bg-[var(--secondary)]",
    "bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]",
    "bg-[color-mix(in_oklch,var(--primary),transparent)]",
    "bg-[var(--primary,var(--secondary))]",
    "fill-[currentColor]",
    "bg-[url(/a/red.svg)]",
    "text-[length:var(--x)]",
    "border-[length:var(--w)]",
    "bg-(--primary)",
    "bg-(--color-primary)",
    "text-(color:--foreground)",
    "border-(length:--w)",
  ])("passes %s (no color, or only tokens)", (value) => {
    expect(arbitraryColor(value, TOKENS)).toBeNull()
  })
})

describe("arbitraryPropertyColor", () => {
  test.each([
    ["color", "red", "red"],
    ["background", "rgb(1_2_3)", "rgb("],
    ["background-color", "AccentColor", "accentcolor"],
    ["border-color", "var(--zzz)", "var(--zzz)"],
    ["color", "var(--primary,red)", "red"],
    ["--x", "red", "red"],
    ["--x", "oklch(0.5_0.1_10)", "oklch("],
    ["mask-image", "linear-gradient(#000,transparent)", "#000"],
    ["--x", "var(--a,red)", "red"],
    ["text-emphasis-color", "red", "red"],
    ["-webkit-text-fill-color", "red", "red"],
  ])("reports [%s:%s]", (property, value, found) => {
    expect(arbitraryPropertyColor(property, value, TOKENS)).toBe(found)
  })

  test.each([
    ["color", "var(--primary)"],
    ["background", "url(/a/red.svg)"],
    ["--cell-radius", "var(--radius-4xl)"],
    ["--card-spacing", "--spacing(6)"],
    ["grid-area", "field"],
    ["mask-image", "linear-gradient(black,transparent)"],
  ])("passes [%s:%s]", (property, value) => {
    expect(arbitraryPropertyColor(property, value, TOKENS)).toBeNull()
  })
})

describe("inlineStyleColor", () => {
  test.each([
    ["color", "red", "red"],
    ["backgroundColor", "#fff", "#fff"],
    ["borderColor", "var(--zzz)", "var(--zzz)"],
    ["boxShadow", "0 0 0 1px rgb(0 0 0)", "rgb("],
    ["WebkitTextFillColor", "red", "red"],
    ['"--accent"', "red", "red"],
  ])("reports %s: %s", (property, value, found) => {
    expect(inlineStyleColor(property, value, TOKENS)).toBe(found)
  })

  test.each([
    ["backgroundColor", "var(--primary)"],
    ["visibility", "hidden"],
    ["minHeight", "12px"],
    ["--voice-bar-index", "3"],
    ['"--accent"', "var(--zzz)"],
  ])("passes %s: %s", (property, value) => {
    expect(inlineStyleColor(property, value, TOKENS)).toBeNull()
  })
})

describe("inlineStyleSpans", () => {
  test("covers a one-line and a multi-line style attribute, and nothing after", () => {
    const lines = [
      '<div style={{ color: "red" }} title={{ color: "red" }} />',
      'const label = { color: "red" }',
      "<div",
      "  style={{",
      "    minHeight: height(rows),",
      '    color: "red",',
      "  }}",
      "/>",
      'const other = { color: "red" }',
    ]
    expect(inlineStyleSpans(lines)).toEqual([
      [[5, 29]],
      [],
      [],
      [[2, 10]],
      [[0, 28]],
      [[0, 17]],
      [[0, 4]],
      [],
      [],
    ])
  })

  // Review finding: braces in strings and comments were counted.
  test("ignores braces in strings and comments", () => {
    const lines = [
      '<div style={{ content: "{" }} />',
      "<div style={{ // } not the end",
      '  content: "}",',
      "}} />",
      'const x = { color: "red" }',
    ]
    const spans = inlineStyleSpans(lines)
    expect(spans[0]).toEqual([[5, 29]])
    expect(spans[1]).toHaveLength(1)
    expect(spans[2]).toEqual([[0, 15]])
    expect(spans[3]).toEqual([[0, 2]])
    expect(spans[4]).toEqual([])
  })

  // Review finding: the quote state was reset at every line.
  test("carries template text across lines", () => {
    const lines = [
      "<div style={{ background: `linear-gradient(",
      '  var(--primary), var(--secondary))`, color: "var(--primary)" }} />',
      'export const p = { borderColor: "red" }',
    ]
    const spans = inlineStyleSpans(lines)
    expect(spans[1]).toEqual([[0, 64]])
    expect(spans[2]).toEqual([])
  })

  // Review finding: only the first style attribute of a line was spanned.
  test("finds every style attribute on a line", () => {
    const line =
      '<><a style={{ color: "var(--primary)" }} /><b style={{ color: "red" }} /></>'
    expect(inlineStyleSpans([line])).toEqual([
      [
        [5, 40],
        [46, 70],
      ],
    ])
  })

  test("does not take data-style for a style attribute", () => {
    expect(inlineStyleSpans(['<div data-style={{ color: "red" }} />'])).toEqual(
      [[]],
    )
  })
})

describe("icon size", () => {
  // CIN-100 round 3: the rule is exact — the one icon size is 16px, in app
  // code and in src/components/ui alike.
  test("is exactly 16px", () => {
    expect(ICON_EXACT_PX).toBe(16)
  })
})

describe("tablerIconNames", () => {
  test("collects the default and named imports from ~icons/tabler/*", () => {
    const source = [
      'import PlusIcon from "~icons/tabler/plus"',
      'import { IconSearch } from "~icons/tabler/search"',
      'import { trash as Trash2Icon } from "~icons/tabler/trash"',
    ].join("\n")
    expect(tablerIconNames(source).sort()).toEqual([
      "IconSearch",
      "PlusIcon",
      "Trash2Icon",
    ])
  })

  test("ignores ?raw imports, local aliases and other icon sources", () => {
    const source = [
      'import SlashIcon from "~icons/tabler/slash?raw"',
      "const GroupIcon = PlusIcon",
      'import XIcon from "~icons/lucide/x"',
    ].join("\n")
    expect(tablerIconNames(source)).toEqual([])
  })

  test("takes the name of an aliased import", () => {
    const source = 'import { default as P } from "~icons/tabler/plus"'
    expect(tablerIconNames(source)).toEqual(["P"])
  })

  test("sees only real import declarations, not comments or strings", () => {
    const source = [
      '// import InComment from "~icons/tabler/plus"',
      '/* import InBlock from "~icons/tabler/plus" */',
      'const a = `import InTemplate from "~icons/tabler/plus"`',
      "const b = 'import InString from \"~icons/tabler/plus\"'",
    ].join("\n")
    expect(tablerIconNames(source)).toEqual([])
  })
})

describe("svgScopedSizeSteps", () => {
  test("reads only selectors that target the svg", () => {
    // These size the element that carries them, not the icon.
    expect(svgScopedSizeSteps('"has-[svg]:size-5"')).toEqual([])
    expect(svgScopedSizeSteps('"has-[>svg]:size-5"')).toEqual([])
    expect(svgScopedSizeSteps('"group-has-[svg]:size-5"')).toEqual([])
    expect(svgScopedSizeSteps('"data-[kind=svg]:size-5"')).toEqual([])
    expect(svgScopedSizeSteps('"[&:has(svg)]:size-5"')).toEqual([])
    expect(svgScopedSizeSteps('"[&_svg_path]:size-5"')).toEqual([])
    // These size the icon, with whatever comes before the selector.
    for (const selector of [
      "[&_svg]",
      "[&>svg]",
      "[&>button>svg]",
      "[&_svg.icon]",
      "[&_svg:first-child]",
      "*:[svg]",
      "**:[svg]",
      "**:[.a>svg]",
      "md:[&_svg]",
      "data-selected:*:[svg]",
    ]) {
      expect(svgScopedSizeSteps(`"${selector}:size-5"`)).toEqual([
        { px: 20, utility: "size-5" },
      ])
    }
  })

  test("sees arbitrary values, variants and min/max forms", () => {
    expect(svgScopedSizeSteps('"[&_svg]:size-[20px]"')).toEqual([
      { px: 20, utility: "size-[20px]" },
    ])
    expect(svgScopedSizeSteps('"[&>svg]:w-[1.5rem]"')).toEqual([
      { px: 24, utility: "w-[1.5rem]" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:h-[1em]"')).toEqual([
      { px: null, utility: "h-[1em]" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:md:size-5"')).toEqual([
      { px: 20, utility: "md:size-5" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:min-w-5"')).toEqual([
      { px: 20, utility: "min-w-5" },
    ])
    expect(
      svgScopedSizeSteps("\"[&_svg:not([class*='size-'])]:size-[20px]\""),
    ).toEqual([{ px: 20, utility: "size-[20px]" }])
    expect(svgScopedSizeSteps('"[&_svg]:size-[16px]"')).toEqual([
      { px: 16, utility: "size-[16px]" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:size-[var(--x)]"')).toEqual([])
  })

  test("sees size-N, w-N and h-N on the svg-scoped selectors", () => {
    expect(svgScopedSizeSteps('"[&>svg]:size-3.5"')).toEqual([
      { px: 14, utility: "size-3.5" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:size-5"')).toEqual([
      { px: 20, utility: "size-5" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:w-5"')).toEqual([
      { px: 20, utility: "w-5" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:h-5"')).toEqual([
      { px: 20, utility: "h-5" },
    ])
    expect(
      svgScopedSizeSteps("\"[&_svg:not([class*='size-'])]:size-4\""),
    ).toEqual([{ px: 16, utility: "size-4" }])
    expect(
      svgScopedSizeSteps("\"*:[svg:not([class*='size-'])]:size-4\""),
    ).toEqual([{ px: 16, utility: "size-4" }])
    // Two icons on one line are both seen.
    expect(
      svgScopedSizeSteps(
        'cn("[&>svg]:size-2.5", "[&_svg:not([class*=\'size-\'])]:size-3")',
      ),
    ).toEqual([
      { px: 10, utility: "size-2.5" },
      { px: 12, utility: "size-3" },
    ])
  })

  test("sees the exact 16px and ignores non-numeric values", () => {
    expect(svgScopedSizeSteps('"[&_svg]:size-4"')).toEqual([
      { px: 16, utility: "size-4" },
    ])
    expect(svgScopedSizeSteps('"[&_svg]:size-full"')).toEqual([])
  })
})

describe("iconSizeViolations", () => {
  const imports = (names: string) =>
    names
      .split(" ")
      .map((n) => `import ${n} from "~icons/tabler/${n.toLowerCase()}"`)
      .join("\n")

  test("reports an explicit size that is not 16px, with the line", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className="size-5" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reports a size below 16px too", () => {
    const source = `${imports("SearchIcon")}\nconst el = <SearchIcon className="size-3.5" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 14, utility: "size-3.5", icon: "SearchIcon" },
    ])
  })

  test("passes the exact 16px, unsized icons and size-4 conditionals", () => {
    const source = `${imports("PlusIcon SearchIcon")}\nconst el = <PlusIcon className="size-4" />\nconst el2 = <SearchIcon />\nconst el3 = <PlusIcon className={active ? "size-4" : "size-4"} />`
    expect(iconSizeViolations(source)).toEqual([])
  })

  test("does not match local components that look like icons", () => {
    // No ~icons/tabler import in the file: IconButton and TraceIcon are
    // local components, and the bare size-N utilities on non-icons (span,
    // div) stay out of the rule — the false positive the round-3 review
    // caught.
    const source = [
      "const el = (",
      "  <IconButton",
      '    aria-label="Open"',
      "  >",
      '    <span className="size-5">x</span>',
      "  </IconButton>",
      ")",
      'const other = <TraceIcon className="size-8" />',
      'const box = <div className="size-8" />',
    ].join("\n")
    expect(iconSizeViolations(source)).toEqual([])
  })

  test("sees w-N and h-N on the icon tag", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className="h-5 w-5" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 20, utility: "h-5", icon: "PlusIcon" },
      { line: 2, px: 20, utility: "w-5", icon: "PlusIcon" },
    ])
  })

  test("sees every branch of a conditional className", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className={active ? "size-4" : "size-5"} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("sees the size on the attribute lines of a multi-line tag", () => {
    const source = [
      imports("FolderIcon"),
      "const el = (",
      "  <FolderIcon",
      '    className="mt-1.5 size-6 text-muted-foreground"',
      '    data-testid="project-icon"',
      "  />",
      ")",
    ].join("\n")
    expect(iconSizeViolations(source)).toEqual([
      { line: 4, px: 24, utility: "size-6", icon: "FolderIcon" },
    ])
  })

  test("sees arbitrary px sizes and variant prefixes", () => {
    const source = `${imports("PlusIcon MinusIcon")}\nconst a = <PlusIcon className="size-[20px]" />\nconst b = <MinusIcon className="md:size-5" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-[20px]", icon: "PlusIcon" },
      { line: 4, px: 20, utility: "md:size-5", icon: "MinusIcon" },
    ])
  })

  test("ignores non-numeric sizes and svg-scoped utilities on the tag", () => {
    const source = `${imports("PlusIcon")}\nconst a = <PlusIcon className="w-full h-auto" />\nconst b = <PlusIcon className="[&_svg]:size-5" />`
    // The svg-scoped utility on the tag is the line rule's: it does not
    // double-report it, and `w-full`/`h-auto` carry no number.
    expect(iconSizeViolations(source)).toEqual([])
  })

  test("does not close the tag on a /> inside a string", () => {
    const source = [
      imports("PlusIcon"),
      'const el = <PlusIcon title="/>"',
      'className="size-5" />',
    ].join("\n")
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("does not close the tag on a > inside an arrow function", () => {
    const source = [
      imports("PlusIcon"),
      "const el = (",
      "  <PlusIcon",
      '    data-x={(v: number) => (v > 0 ? "a" : "b")}',
      '    className="size-5"',
      "  />",
      ")",
    ].join("\n")
    expect(iconSizeViolations(source)).toEqual([
      { line: 5, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reads an icon passed as a prop", () => {
    const source = `${imports("PlusIcon MenuIcon")}\nconst el = <MenuIcon icon={<PlusIcon className="size-5" />} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("does not see hand-drawn components, comments or strings", () => {
    const source = [
      imports("PlusIcon"),
      'const el = <StatusIcon className="size-5" />',
      'const mark = <svg className="size-3.5" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5" /></svg>',
      '// <PlusIcon className="size-6" />',
      'const note = \'<PlusIcon className="size-5" />\' + "x"',
    ].join("\n")
    // StatusIcon is hand-drawn (not a ~icons/tabler import), the raw <svg>
    // is a hand-drawn element, and the other two tags sit in a comment and
    // a string.
    expect(iconSizeViolations(source)).toEqual([])
  })

  test("reports only the sized icon when several share a line", () => {
    const source = `${imports("PlusIcon Trash2Icon")}\nconst el = <span><Trash2Icon /><PlusIcon className="size-5" /></span>`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  // CIN-100 round 4: what the generated component lets past the plugin.
  test("reports width and height props, which beat the plugin", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon width={40} height="40" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 40, utility: "width={40}", icon: "PlusIcon" },
      { line: 2, px: 40, utility: 'height="40"', icon: "PlusIcon" },
    ])
  })

  test("reports a width or height that is not a literal", () => {
    const source = `${imports("PlusIcon")}\nconst a = <PlusIcon width={size} />\nconst b = <PlusIcon height={open ? 16 : 40} />\nconst c = <PlusIcon width="1em" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: null, utility: "width={size}", icon: "PlusIcon" },
      {
        line: 3,
        px: null,
        utility: "height={open ? 16 : 40}",
        icon: "PlusIcon",
      },
      { line: 4, px: null, utility: 'width="1em"', icon: "PlusIcon" },
    ])
  })

  test("passes a literal 16 in every form", () => {
    const source = `${imports("PlusIcon")}\nconst a = <PlusIcon width={16} height="16" />\nconst b = <PlusIcon width="16px" style={{ height: 16, width: "16px", color: "red" }} />`
    expect(iconSizeViolations(source)).toEqual([])
  })

  test("reports a style size on the tag", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon style={{ width: 40, minHeight: "2rem" }} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 40, utility: "width: 40", icon: "PlusIcon" },
      { line: 2, px: null, utility: 'minHeight: "2rem"', icon: "PlusIcon" },
    ])
  })

  test("reports min/max sizes and an em size in a class", () => {
    const source = `${imports("PlusIcon")}\nconst a = <PlusIcon className="min-w-5" />\nconst b = <PlusIcon className="size-[1em]" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 20, utility: "min-w-5", icon: "PlusIcon" },
      { line: 3, px: null, utility: "size-[1em]", icon: "PlusIcon" },
    ])
  })

  test("reports an import query other than ?raw, in .ts and .tsx", () => {
    const query = 'import P from "~icons/tabler/plus?width=40&height=40"'
    const expected = [
      {
        line: 1,
        px: null,
        utility: "?width=40&height=40",
        icon: "plus",
      },
    ]
    expect(iconSizeViolations(query)).toEqual(expected)
    // `.ts` keeps its grammar: `<string>c` is a type assertion, not a tag.
    expect(iconSizeViolations(`${query}\nconst b = <string>c`, "x.ts")).toEqual(
      expected,
    )
    expect(
      iconSizeViolations('import S from "~icons/tabler/slash?raw"', "x.ts"),
    ).toEqual([])
  })

  test("reports the query of a re-export and of a dynamic import", () => {
    const source = [
      'export { default as A } from "~icons/tabler/a?width=40"',
      'const b = import("~icons/tabler/b?height=40")',
    ].join("\n")
    expect(iconSizeViolations(source).map((v) => v.line)).toEqual([1, 2])
  })

  test("reads the outer tag after an icon passed as a prop", () => {
    const source = `${imports("PlusIcon MinusIcon")}\nconst el = <PlusIcon children={<MinusIcon className="size-4" />} className="size-5" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reports both tags when both are wrong", () => {
    const source = `${imports("PlusIcon MinusIcon")}\nconst el = <PlusIcon children={<MinusIcon className="size-3" />} className="size-5" />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
      { line: 3, px: 12, utility: "size-3", icon: "MinusIcon" },
    ])
  })

  test("does not take a local component named in a comment for an icon", () => {
    const source = [
      '// import FakeIcon from "~icons/tabler/plus"',
      "const FakeIcon = (props) => <span {...props} />",
      'const el = <FakeIcon className="size-5" />',
    ].join("\n")
    expect(iconSizeViolations(source)).toEqual([])
  })

  test("is not thrown off by a quote in a regex or in JSX text", () => {
    const regex = `${imports("PlusIcon")}\nconst re = /"/\nconst el = <PlusIcon className="size-5" />`
    expect(iconSizeViolations(regex)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
    const text = `${imports("PlusIcon")}\nconst el = <div>It's <PlusIcon className="size-5" /></div>`
    expect(iconSizeViolations(text)).toEqual([
      { line: 2, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reads a template class, its text around the interpolation", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className={\`size-5 \${tone} w-6\`} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 20, utility: "size-5", icon: "PlusIcon" },
      { line: 2, px: 24, utility: "w-6", icon: "PlusIcon" },
    ])
  })

  test("reads the keys of a cn() object", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className={cn("text-primary", { "size-5": big })} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reads every static key of a style object", () => {
    const source = `${imports("PlusIcon")}\nconst a = <PlusIcon style={{ "width": 40 }} />\nconst b = <PlusIcon style={{ ["height"]: 40 }} />`
    expect(iconSizeViolations(source).map((v) => [v.line, v.px])).toEqual([
      [2, 40],
      [3, 40],
    ])
  })

  test("reports a style shorthand, which is not a literal", () => {
    const source = `${imports("PlusIcon")}\nconst width = 40\nconst el = <PlusIcon style={{ width }} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: null, utility: "width", icon: "PlusIcon" },
    ])
  })

  test("reads the value of a class, not how its source is written", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className={"size-\\u0035"} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 2, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reports the line of a size in a multi-line template", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className={\`text-primary\n  size-5\`} />`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reads a conditional variant that only mentions svg", () => {
    const source = `${imports("PlusIcon")}\nconst el = <PlusIcon className="data-[kind=svg]:size-5" />`
    expect(iconSizeViolations(source)).toEqual([
      {
        line: 2,
        px: 20,
        utility: "size-5",
        icon: "PlusIcon",
      },
    ])
  })

  // A recorded limit: names are not resolved through scopes. It errs on the
  // strict side, and renaming the parameter clears it (DESIGN.md).
  test("takes a parameter named like an imported icon for the icon", () => {
    const source = `${imports("PlusIcon")}\nfunction render(PlusIcon: typeof Local) {\n  return <PlusIcon className="size-5" />\n}`
    expect(iconSizeViolations(source)).toEqual([
      { line: 3, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })

  test("reports the line inside CRLF text", () => {
    const source = `${imports("PlusIcon")}\r\nconst el = (\r\n  <PlusIcon\r\n    className="size-5"\r\n  />\r\n)`
    expect(iconSizeViolations(source)).toEqual([
      { line: 4, px: 20, utility: "size-5", icon: "PlusIcon" },
    ])
  })
})

describe("iconSizeMessage", () => {
  test("names the px when there is one, and the piece when there is not", () => {
    expect(
      iconSizeMessage({ px: 20, utility: "size-5", icon: "PlusIcon" }),
    ).toBe(
      "Icon at 20px (size-5) in <PlusIcon>; every explicit icon size must be exactly 16px (size-4).",
    )
    expect(iconSizeMessage({ px: null, utility: "?width=40" })).toBe(
      "Icon sized by ?width=40; every explicit icon size must be exactly 16px (size-4).",
    )
  })
})

describe("lineAllows", () => {
  test("needs the rule and a reason, on the line or the one above", () => {
    const comment = "// design-lint: allow arbitrary-radius — preset corner"
    expect(lineAllows("arbitrary-radius", "x", comment)).toBe(true)
    expect(lineAllows("arbitrary-radius", `x ${comment}`, "")).toBe(true)
    expect(lineAllows("arbitrary-font-size", "x", comment)).toBe(false)
    expect(
      lineAllows(
        "arbitrary-radius",
        "x",
        "// design-lint: allow arbitrary-radius",
      ),
    ).toBe(false)
  })

  test("never skips the icon size", () => {
    expect(
      lineAllows(
        "icon-size",
        "x",
        "// design-lint: allow icon-size — preset glyph",
      ),
    ).toBe(false)
  })

  test("a legacy icon-xs marker does not skip it either", () => {
    expect(lineAllows("icon-size", "x", "// design-lint: icon-xs — Mira")).toBe(
      false,
    )
  })
})
