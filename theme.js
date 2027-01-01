// Set the palette in the head so a saved override applies before the first paint.
(() => {
  const key = "egri.website.theme";
  const night = document.querySelector("#night");
  const system = window.matchMedia?.("(prefers-color-scheme: light)");
  const color = document.querySelector('meta[name="theme-color"]');
  let mode = "system";

  function apply() {
    const dark = mode === "dark" || (mode === "system" && !system?.matches);
    night.media = dark ? "all" : "not all";
    color.content = dark ? "#030a20" : "#e3faf5";
    document.documentElement.dataset.mode = mode;

    const picker = document.querySelector("#theme");
    if (!picker) return;
    picker.value = mode;
    picker.title = [picker.getAttribute("aria-label"), picker.selectedOptions[0].textContent].join(" · ");
    for (const source of document.querySelectorAll("picture source")) {
      source.media = night.media;
    }
    const preview = document.querySelector(".preview");
    preview.href = dark ? preview.querySelector("source").srcset : preview.querySelector("img").src;
  }

  function restore() {
    let saved;
    try {
      saved = localStorage.getItem(key);
    } catch {
      // Storage can be blocked, in which case the system preference is still available.
    }
    mode = saved === "dark" || saved === "light" ? saved : "system";
    apply();
  }
  restore();
  system?.addEventListener?.("change", apply);
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) restore();
  });
  document.addEventListener("DOMContentLoaded", () => {
    const picker = document.querySelector("#theme");
    picker.closest("label").hidden = false;
    picker.addEventListener("change", () => {
      mode = picker.value;
      apply();
      try {
        if (mode === "system") localStorage.removeItem(key);
        else localStorage.setItem(key, mode);
      } catch {
        // The selected theme still works for this page.
      }
    });
    apply();
  });
})();
