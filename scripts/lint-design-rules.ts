/**
 * Pure helpers behind the `code` pass of `scripts/lint-design.ts`, kept
 * apart so they can be unit-tested without reading the repository.
 */

import ts from "typescript"

/**
 * The one size every Tabler icon renders at: 16px (`size-4`). The
 * `unplugin-icons` customizer (`icon-plugin-options.ts`) sets `width` and
 * `height` to `"16"` on every icon, so a classless icon already renders at
 * 16px by construction. Those two are defaults, though: the generated
 * component spreads its props after them, so a `width` prop and an import
 * query such as `?width=40` beat them, and a class beats them through CSS.
 * The rule below closes those paths: the only explicit size the contract
 * allows is 16px, above or below fails, in `src/components/ui/` and
 * everywhere else in `src/`. The preset b1tNnAT7w (Mira) glyph sizes (14px
 * in controls, 10–12px in `xs`/`sm` controls and badges) do not apply.
 */
export const ICON_EXACT_PX = 16

const TABLER_PREFIX = "~icons/tabler/"

/**
 * The file parsed by the TypeScript compiler. A hand-written scanner cannot
 * tell a regex, JSX text or a comment from code, and each of those hid or
 * invented icon tags in review (CIN-100 round 4). The extension picks the
 * grammar: `<T>x` is a type assertion in `.ts` and a tag in `.tsx`.
 */
const parseSource = (source: string, fileName: string): ts.SourceFile =>
  ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false)

/** The `?query` of a module path, without the `?`; empty when it has none. */
function moduleQuery(path: string): string {
  const at = path.indexOf("?")
  return at === -1 ? "" : path.slice(at + 1)
}

function importedIcons(file: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const { importClause: clause, moduleSpecifier: from } = statement
    if (!ts.isStringLiteral(from) || clause === undefined) continue
    if (!from.text.startsWith(TABLER_PREFIX)) continue
    if (moduleQuery(from.text) === "raw") continue
    if (clause.name !== undefined) names.add(clause.name.text)
    const bindings = clause.namedBindings
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) names.add(element.name.text)
    }
  }
  return names
}

/**
 * The local names a file imports from `~icons/tabler/*` — the Tabler icons
 * the icon-size rule sees in that file. Only real import declarations count,
 * so hand-drawn components (`StatusIcon`, `PriorityIcon`…) and a name in a
 * comment or a string stay out without a name list. `?raw` imports are raw
 * SVG strings (the editor's "/" menu), not components. A local alias such as
 * `const GroupIcon = PlusIcon` or an `import * as` is not a binding of an
 * icon either (the plugin and the e2e cover those; DESIGN.md records the
 * limit).
 */
export function tablerIconNames(
  source: string,
  fileName = "icons.tsx",
): string[] {
  if (!source.includes(TABLER_PREFIX)) return []
  return [...importedIcons(parseSource(source, fileName))]
}

/**
 * The size value of a utility: `size-N`, `w-N`, `h-N`, their `min-`/`max-`
 * forms and the arbitrary `-[Npx]`/`-[Nrem]`/`-[Nem]`. Non-numeric values
 * (`w-full`, `h-auto`, `size-[length:var(--x)]`) carry no number and are out
 * of the rule. Groups: the step, then the arbitrary number and its unit.
 */
const SIZE_VALUE =
  /(?:(?:min|max)-)?(?:size|w|h)-(?:(\d*\.?\d+)(?![\d.\w-])|\[(\d*\.?\d+)(px|rem|em)\])/
    .source

/**
 * A variant whose selector targets the svg itself: `[&_svg]:`, `[&>svg]:`,
 * `[&_svg:not([class*='size-'])]:`, `*:[svg]:`, `**:[.a>svg]:`. A variant
 * that only mentions svg sizes the element that carries it, not the icon:
 * `has-[svg]:size-5` and `data-[kind=svg]:size-5` size the parent, and
 * `[&_svg_path]:` targets the path.
 */
const SVG_SCOPE =
  /(?<![\w-])(?:\[&\S*?[_>+~]|\*{1,2}:\[(?:\S*?[_>+~])?)svg(?:\.[\w-]+|:[\w-]+(?:\([^()\s]*\))?)*\]:/
    .source
const ENDS_IN_SVG_SCOPE = new RegExp(`${SVG_SCOPE}$`)

/** An `em` follows the font, so it has no fixed px and is never the 16px. */
function sizePx(
  step: string | undefined,
  arbitrary: string | undefined,
  unit: string | undefined,
): number | null {
  if (arbitrary === undefined) return Number(step) * 4
  if (unit === "em") return null
  return unit === "rem" ? Number(arbitrary) * 16 : Number(arbitrary)
}

/**
 * An explicit size utility in one class token, with any variant prefix
 * (`md:size-5`), which the utility keeps so the message names the class the
 * source carries. Null when the token is an svg-scoped selector utility
 * (`[&_svg]:size-N`, `[&>svg]:w-N` and the shadcn
 * `[&_svg:not([class*='size-'])]:size-N` form): the line rule checks those,
 * so the tag rule does not double-report them.
 */
const SIZE_UTIL = new RegExp(`(?<![\\w-])(?:[\\w-]+:)*${SIZE_VALUE}`, "g")

function tokenSizePx(
  token: string,
): { px: number | null; utility: string } | null {
  SIZE_UTIL.lastIndex = 0
  const m = SIZE_UTIL.exec(token)
  if (m === null) return null
  if (ENDS_IN_SVG_SCOPE.test(token.slice(0, m.index))) return null
  return { px: sizePx(m[1], m[2], m[3]), utility: m[0] }
}

/** One explicit size an icon carries that is not 16px. */
export interface IconSizeViolation {
  /** 1-based line of the source file the size sits on. */
  line: number
  /** The size in px; null when it is not a literal size (`width={n}`, `?width=40`). */
  px: number | null
  /** The offending piece (`size-5`, `size-[20px]`, `width={40}`, `?width=40`…). */
  utility: string
  /** The icon: the name the tag uses, or the module of an import query. */
  icon: string
}

/** The px of a literal size (`40`, `"40"`, `"40px"`); null for anything else. */
function literalPx(value: ts.Expression | undefined): number | null {
  if (value === undefined) return null
  if (ts.isNumericLiteral(value)) return Number(value.text)
  if (!ts.isStringLiteralLike(value)) return null
  const m = /^(\d*\.?\d+)(?:px)?$/.exec(value.text.trim())
  return m === null ? null : Number(m[1])
}

/** The `width` and `height` an icon must not carry: they beat the plugin's. */
const SIZE_ATTRIBUTES = new Set(["width", "height"])
const SIZE_STYLE_PROPERTIES = new Set([
  "width",
  "height",
  "minWidth",
  "minHeight",
  "maxWidth",
  "maxHeight",
  "inlineSize",
  "blockSize",
])

/** The name of an object key known statically: `a`, `"a"`, `["a"]`. */
function staticKey(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text
  if (ts.isComputedPropertyName(name)) {
    const key = name.expression
    return ts.isStringLiteralLike(key) ? key.text : undefined
  }
  return undefined
}

/** The `~icons/tabler/*` module a statement or an `import()` names, if any. */
function tablerModule(node: ts.Node): ts.StringLiteralLike | undefined {
  let target: ts.Expression | undefined
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    target = node.moduleSpecifier
  } else if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword
  ) {
    target = node.arguments[0]
  }
  if (target === undefined || !ts.isStringLiteralLike(target)) return undefined
  return target.text.startsWith(TABLER_PREFIX) ? target : undefined
}

/**
 * Every explicit icon size in the file that is not 16px:
 *
 * - on a tag of a name the file imports from `~icons/tabler/*`, each string
 *   of its `className` (a literal, the text of a template, every branch of a
 *   conditional or `cn(…)` call), so `active ? "size-4" : "size-5"`,
 *   `h-5 w-5`, `size-[20px]` and `md:size-5` are all seen;
 * - on the same tag, a `width` or `height` prop and a `style` size, because
 *   they beat the plugin's attributes; a value that is not a literal fails
 *   too, since it cannot be shown to be 16px;
 * - any query on a Tabler module other than `?raw`, because `?width=40` also
 *   beats the plugin.
 *
 * Each tag reads only its own attributes, so an icon passed as a prop is its
 * own tag. A `{...props}` spread, a `style` object in a variable and the
 * dynamic part of a template (`size-${n}`) cannot be read statically. Names
 * are not resolved through scopes: a parameter named like an imported icon
 * counts as that icon, which errs on the strict side and goes away by renaming
 * it. DESIGN.md records these limits. The
 * `[&_svg…]:size-N` line rule keeps its own pass, because it also sizes svgs
 * this rule does not own.
 */
export function iconSizeViolations(
  source: string,
  fileName = "icons.tsx",
): IconSizeViolation[] {
  if (!source.includes(TABLER_PREFIX)) return []
  const file = parseSource(source, fileName)
  const icons = importedIcons(file)
  const violations: IconSizeViolation[] = []
  const report = (
    position: number,
    px: number | null,
    utility: string,
    icon: string,
  ) => {
    const line = file.getLineAndCharacterOfPosition(position).line + 1
    violations.push({ line, px, utility, icon })
  }

  const readClasses = (node: ts.Node, icon: string) => {
    if (
      ts.isJsxElement(node) ||
      ts.isJsxSelfClosingElement(node) ||
      ts.isJsxFragment(node)
    ) {
      return
    }
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      // The cooked value, as `size-\u0035` reaches the DOM as `size-5`; the
      // offset past the opening delimiter only has to land on the right line.
      const start = node.getStart(file) + 1
      for (const token of node.text.matchAll(/\S+/g)) {
        const size = tokenSizePx(token[0])
        if (size === null || size.px === ICON_EXACT_PX) continue
        report(start + token.index, size.px, size.utility, icon)
      }
      return
    }
    ts.forEachChild(node, (child) => readClasses(child, icon))
  }

  const readAttribute = (attribute: ts.JsxAttribute, icon: string) => {
    if (!ts.isIdentifier(attribute.name)) return
    const name = attribute.name.text
    const init = attribute.initializer
    const value =
      init !== undefined && ts.isJsxExpression(init)
        ? init.expression
        : init !== undefined && ts.isStringLiteral(init)
          ? init
          : undefined
    if (name === "className" || name === "class") {
      if (value !== undefined) readClasses(value, icon)
      return
    }
    if (SIZE_ATTRIBUTES.has(name)) {
      const px = literalPx(value)
      if (px !== ICON_EXACT_PX) {
        report(attribute.getStart(file), px, attribute.getText(file), icon)
      }
      return
    }
    if (
      name !== "style" ||
      value === undefined ||
      !ts.isObjectLiteralExpression(value)
    ) {
      return
    }
    for (const property of value.properties) {
      const isShorthand = ts.isShorthandPropertyAssignment(property)
      if (!isShorthand && !ts.isPropertyAssignment(property)) continue
      const key = staticKey(property.name)
      if (key === undefined || !SIZE_STYLE_PROPERTIES.has(key)) continue
      const px = isShorthand ? null : literalPx(property.initializer)
      if (px !== ICON_EXACT_PX) {
        report(property.getStart(file), px, property.getText(file), icon)
      }
    }
  }

  const visit = (node: ts.Node) => {
    const module = tablerModule(node)
    if (module !== undefined) {
      const query = moduleQuery(module.text)
      if (query !== "" && query !== "raw") {
        const icon = module.text.slice(TABLER_PREFIX.length).split("?")[0]
        report(module.getStart(file), null, `?${query}`, icon)
      }
    }
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      icons.has(node.tagName.text)
    ) {
      for (const attribute of node.attributes.properties) {
        if (ts.isJsxAttribute(attribute)) {
          readAttribute(attribute, node.tagName.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations
}

/**
 * The svg-scoped icon size utilities a line carries, in px, and the utility
 * as the source writes it: `[&_svg]:size-N`, `[&>svg]:w-N`, `[&_svg]:h-N`,
 * the shadcn form `[&_svg:not([class*='size-'])]:size-N`, a variant after the
 * selector (`[&_svg]:md:size-N`), the `min-`/`max-` forms and the arbitrary
 * `-[Npx]` values. Every one sizes the icons inside the control, over the
 * plugin's attributes, so every one must be 16px. `SVG_SCOPE` says which
 * selectors these are.
 */
const SVG_SCOPED_SIZE_PATTERN = new RegExp(
  `${SVG_SCOPE}((?:[\\w-]+:)*${SIZE_VALUE})`,
  "g",
)

/** Every svg-scoped explicit icon size of the line: px and the utility. */
export function svgScopedSizeSteps(
  line: string,
): Array<{ px: number | null; utility: string }> {
  return [...line.matchAll(SVG_SCOPED_SIZE_PATTERN)].map((m) => ({
    px: sizePx(m[2], m[3], m[4]),
    utility: m[1],
  }))
}

/** The message of an `icon-size` finding. */
export function iconSizeMessage(size: {
  px: number | null
  utility: string
  icon?: string
}): string {
  const what =
    size.px === null
      ? `Icon sized by ${size.utility}`
      : `Icon at ${size.px}px (${size.utility})`
  const where = size.icon === undefined ? "" : ` in <${size.icon}>`
  return `${what}${where}; every explicit icon size must be exactly ${ICON_EXACT_PX}px (size-${ICON_EXACT_PX / 4}).`
}

/** The CSS named colors, plus the color keywords that are not a token. */
const NAMED_COLORS = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black " +
    "blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse " +
    "chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan " +
    "darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta " +
    "darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen " +
    "darkslateblue darkslategray darkslategrey darkturquoise darkviolet " +
    "deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite " +
    "forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green " +
    "greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender " +
    "lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan " +
    "lightgoldenrodyellow lightgray lightgreen lightgrey lightpink " +
    "lightsalmon lightseagreen lightskyblue lightslategray lightslategrey " +
    "lightsteelblue lightyellow lime limegreen linen magenta maroon " +
    "mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen " +
    "mediumslateblue mediumspringgreen mediumturquoise mediumvioletred " +
    "midnightblue mintcream mistyrose moccasin navajowhite navy oldlace " +
    "olive olivedrab orange orangered orchid palegoldenrod palegreen " +
    "paleturquoise palevioletred papayawhip peachpuff peru pink plum " +
    "powderblue purple rebeccapurple red rosybrown royalblue saddlebrown " +
    "salmon sandybrown seagreen seashell sienna silver skyblue slateblue " +
    "slategray slategrey snow springgreen steelblue tan teal thistle tomato " +
    "turquoise violet wheat white whitesmoke yellow yellowgreen " +
    // CSS system colors: they follow the OS theme, not DESIGN.md.
    "accentcolor accentcolortext activetext buttonborder buttonface " +
    "buttontext canvas canvastext field fieldtext graytext highlight " +
    "highlighttext linktext mark marktext selecteditem selecteditemtext " +
    "visitedtext"
  ).split(" "),
)
// `transparent` and `currentColor` carry no hue of their own (the second
// follows the text color, which comes from a token), so they are not
// literal colors: `color-mix(…,transparent)` and `fill-[currentColor]` pass.

// A color function call, in any case. `_` is a space in Tailwind arbitrary
// values and a word character for `\b`, so the boundary is "not a letter or
// a dash" (`color(` must not match inside `color-mix(`).
const COLOR_FUNCTION =
  /(?<![a-z-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|device-cmyk|light-dark)\(/i
const HEX_COLOR = /#[0-9a-f]{3,8}(?![0-9a-z])/i
// `url(…)` holds a path, not a color: `bg-[url(/a/red.svg)]` passes.
const URL_REF = /url\([^)]*\)/gi
// Tailwind's data-type hints. A non-color hint (`text-[length:var(--x)]`)
// makes the value a length or a number, so it is not checked as a color.
// `image:` and `url:` are not here: a gradient carries colors, so those
// values are checked like `color:` ones.
const NON_COLOR_HINT =
  /^(?:length|number|percentage|integer|position|size|line-width|bg-size|absolute-size|relative-size|family-name|generic-name|angle|vector|ratio):/i
const COLOR_HINT = /^(?:color|image|url):/i

/** The body of a Tailwind arbitrary value: what sits between `[` and `]`. */
function bracketBody(value: string): string {
  const open = value.indexOf("[")
  const close = value.lastIndexOf("]")
  return value.slice(open + 1, close > open ? close : undefined)
}

/** A `var(--name, fallback)` reference; `fallback` is "" when absent. */
interface VarRef {
  name: string
  fallback: string
}

/**
 * Splits a value into its `var(…)` references (in any case, with balanced
 * parentheses, so a fallback such as `rgb(1_2_3)` stays inside its reference)
 * and the rest of the text with each reference replaced by a space.
 */
function splitVars(text: string): { refs: VarRef[]; rest: string } {
  const refs: VarRef[] = []
  let rest = ""
  let i = 0
  while (i < text.length) {
    const start = text.slice(i).search(/var\(/i)
    if (start === -1) {
      rest += text.slice(i)
      break
    }
    const at = i + start
    rest += text.slice(i, at)
    let depth = 0
    let end = at + 3
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++
      else if (text[end] === ")" && --depth === 0) break
    }
    const inner = text.slice(at + 4, end)
    const comma = inner.indexOf(",")
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim()
    refs.push({ name, fallback: comma === -1 ? "" : inner.slice(comma + 1) })
    rest += " "
    i = end + 1
  }
  return { refs, rest }
}

/**
 * The first literal color in `text` (a hex, a color function such as
 * `oklch(`/`device-cmyk(`/`light-dark(`, a CSS named or system color), or
 * null. `url(…)` paths are ignored. `var(--…)` references must be removed
 * first; they are checked against the token list separately.
 */
export function literalColor(text: string): string | null {
  const plain = text.replace(URL_REF, " ")
  const hex = plain.match(HEX_COLOR)
  if (hex) return hex[0]
  const fn = plain.match(COLOR_FUNCTION)
  if (fn) return fn[0]
  for (const word of plain.toLowerCase().split(/[^a-z]+/)) {
    if (NAMED_COLORS.has(word)) return word
  }
  return null
}

/**
 * True when `name` is a color token of the contract: `--<token>` or its
 * `@theme` alias `--color-<token>`, where `<token>` is a DESIGN.md color.
 */
function isColorToken(name: string, tokens: ReadonlySet<string>): boolean {
  const bare = name.replace(/^--(?:color-)?/, "")
  return tokens.has(bare)
}

/**
 * The first offending piece of a color value: a variable that is not a
 * DESIGN.md color (as `var(--name)`), a literal color, including one inside a
 * `var()` fallback, or null when every color comes from a token. `names`
 * collects the variables seen, fallbacks included.
 */
function colorOffense(
  text: string,
  tokens: ReadonlySet<string>,
  names: string[] = [],
): string | null {
  const { refs, rest } = splitVars(text)
  for (const ref of refs) {
    names.push(ref.name)
    if (!isColorToken(ref.name, tokens)) return `var(${ref.name})`
    const inFallback = colorOffense(ref.fallback, tokens, names)
    if (inFallback !== null) return inFallback
  }
  return literalColor(rest)
}

/**
 * True when every color in a Tailwind arbitrary value (`shadow-[…]`,
 * `bg-[color-mix(…)]`) is a `var(--token)` naming a DESIGN.md color: at
 * least one such reference, no unknown variable, and no literal color once
 * the references are taken out (fallbacks included). With `fn`, the value
 * must also be that function (`color-mix(`).
 */
export function tokenDerived(
  value: string,
  tokens: ReadonlySet<string>,
  fn?: string,
): boolean {
  const body = bracketBody(value)
  if (fn !== undefined && !body.startsWith(fn)) return false
  const names: string[] = []
  if (colorOffense(body, tokens, names) !== null) return false
  return names.length > 0
}

/**
 * The `arbitrary-color` check for a color utility with an arbitrary value
 * (`bg-[…]`, `text-[…]`, `border-[…]`…) or Tailwind v4's variable shorthand
 * (`bg-(--x)`, `bg-(color:--x)`): null when the value carries no color (a
 * length such as `text-[9px]`, `ring-[3px]`, `fill-[inherit]`, or a value
 * with a non-color type hint such as `border-[length:var(--w)]`) or is
 * token-derived; otherwise the offending piece.
 */
export function arbitraryColor(
  value: string,
  tokens: ReadonlySet<string>,
): string | null {
  const paren = value.match(/-\(([^)]*)\)?$/)
  if (paren && !value.includes("[")) {
    const body = paren[1]
    if (NON_COLOR_HINT.test(body)) return null
    const name = body.replace(COLOR_HINT, "").trim()
    return isColorToken(name, tokens) ? null : `var(${name})`
  }
  const body = bracketBody(value)
  if (NON_COLOR_HINT.test(body)) return null
  return colorOffense(body.replace(COLOR_HINT, ""), tokens)
}

/**
 * CSS properties whose value is a color, matched in kebab case for Tailwind
 * arbitrary properties (`[border-color:…]`) and in camel case for inline
 * styles (`borderColor`).
 */
const COLOR_PROPERTY =
  /^(?:-?webkit-?)?(?:color|text-?emphasis(?:-?color)?|text-?fill-?color|text-?stroke(?:-?color)?|background(?:-?color|-?image)?|border(?:-?(?:top|right|bottom|left|block|inline)(?:-?(?:start|end))?)?(?:-?color)?|outline(?:-?color)?|fill|stroke|caret-?color|accent-?color|text-?decoration(?:-?color)?|column-?rule(?:-?color)?|(?:box|text)-?shadow|scrollbar-?color|stop-?color|flood-?color|lighting-?color)$/i

/**
 * The first literal color in `text`, `var()` fallbacks included, ignoring
 * which variables are named (a custom property may hold any variable, such
 * as `--radius-4xl`).
 */
function literalAnywhere(text: string): string | null {
  const { refs, rest } = splitVars(text)
  for (const ref of refs) {
    const inFallback = literalAnywhere(ref.fallback)
    if (inFallback !== null) return inFallback
  }
  return literalColor(rest)
}

/**
 * The check for a Tailwind arbitrary property (`[color:red]`,
 * `[background:rgb(…)]`, `[--x:red]`). On a color property every color must
 * come from a token; on a custom property no literal color may appear, in a
 * fallback either (its variables are not checked: it may hold a radius or a
 * spacing); on any other property only a hex or a color function is reported
 * (a word such as `field` in `[grid-area:field]` is not a color there). Null
 * when it passes.
 */
export function arbitraryPropertyColor(
  property: string,
  value: string,
  tokens: ReadonlySet<string>,
): string | null {
  if (COLOR_PROPERTY.test(property)) return colorOffense(value, tokens)
  const { rest } = splitVars(value)
  const plain = rest.replace(URL_REF, " ")
  if (property.startsWith("--")) return literalAnywhere(value)
  return plain.match(HEX_COLOR)?.[0] ?? plain.match(COLOR_FUNCTION)?.[0] ?? null
}

/**
 * The check for one inline style entry (`color: "red"` inside
 * `style={{ … }}`): null unless the string literal carries a non-token color
 * on a color property, or a literal color on a custom property
 * (`"--accent": "red"`).
 */
export function inlineStyleColor(
  property: string,
  literal: string,
  tokens: ReadonlySet<string>,
): string | null {
  const key = property.replace(/^["']|["']$/g, "")
  if (key.startsWith("--")) return literalAnywhere(literal)
  if (!COLOR_PROPERTY.test(key)) return null
  return colorOffense(literal, tokens)
}

/**
 * For each line of a file, the `[from, to)` column spans that belong to a JSX
 * `style={…}` attribute, from `style={` to its matching brace (which may sit
 * lines below); a line may hold several. Braces inside quoted strings,
 * template text (which may span lines) and comments do not count.
 */
export function inlineStyleSpans(
  lines: readonly string[],
): Array<Array<[number, number]>> {
  const result: Array<Array<[number, number]>> = []
  const opener = /(?<![\w-])style=\{/g
  let depth = 0
  let quote = ""
  let inBlockComment = false
  for (const line of lines) {
    const spans: Array<[number, number]> = []
    let i = 0
    while (i < line.length) {
      let from = i
      if (depth === 0) {
        opener.lastIndex = i
        const open = opener.exec(line)
        if (open === null) break
        from = open.index
        i = from
      }
      let closed = false
      for (; i < line.length; i++) {
        const ch = line[i]
        if (inBlockComment) {
          if (ch === "*" && line[i + 1] === "/") {
            inBlockComment = false
            i++
          }
        } else if (quote) {
          if (ch === "\\") i++
          else if (ch === quote) quote = ""
        } else if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch
        } else if (ch === "/" && line[i + 1] === "/") {
          i = line.length
          break
        } else if (ch === "/" && line[i + 1] === "*") {
          inBlockComment = true
          i++
        } else if (ch === "{") {
          depth++
        } else if (ch === "}" && --depth === 0) {
          spans.push([from, i + 1])
          i++
          closed = true
          break
        }
      }
      if (!closed) spans.push([from, line.length])
    }
    // Only template text continues on the next line.
    if (quote !== "`") quote = ""
    result.push(spans)
  }
  return result
}

/**
 * True when the line (or the one above) carries
 * `design-lint: allow <rule> — <reason>`. The reason is required. The icon
 * size is not a skippable rule: it is exactly `ICON_EXACT_PX` everywhere in
 * `src/` and no marker changes it.
 */
export function lineAllows(
  rule: string,
  line: string,
  previous: string,
): boolean {
  if (rule === "icon-size") return false
  const allow = new RegExp(`design-lint:\\s*allow\\s+${rule}\\s+—\\s+\\S`)
  return allow.test(line) || allow.test(previous)
}
