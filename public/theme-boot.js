;(() => {
  try {
    const preference =
      localStorage.getItem("cinzel.theme") ||
      localStorage.getItem("planner.theme") ||
      "system"
    if (!localStorage.getItem("cinzel.theme")) {
      localStorage.setItem("cinzel.theme", preference)
      localStorage.removeItem("planner.theme")
    }
    const dark =
      preference === "dark" ||
      (preference !== "light" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches)
    document.documentElement.classList.toggle("dark", dark)
  } catch {
    // Theme bootstrap is best-effort before the app hydrates.
  }
})()
