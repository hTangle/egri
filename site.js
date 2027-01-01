const toggle = document.querySelector("#toggle");
const header = document.querySelector("header");
document.addEventListener("click", (event) => {
  const opened = toggle.getAttribute("aria-expanded") === "true";
  toggle.setAttribute("aria-expanded", String(toggle.contains(event.target) && !opened));
});
header.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && toggle.getAttribute("aria-expanded") === "true") {
    toggle.setAttribute("aria-expanded", "false");
    toggle.focus();
  }
});

const features = document.querySelectorAll(".options details");
const screens = document.querySelectorAll(".phone img");
features.forEach((feature, index) => {
  feature.addEventListener("toggle", () => {
    if (!feature.open) return;
    screens.forEach((screen, i) => {
      screen.hidden = i !== index;
      if (i !== index) features[i].open = false;
    });
  });
});
document.querySelector(".options").classList.add("enhanced");

const dialog = document.querySelector("dialog");
const preview = document.querySelector(".preview");
preview.addEventListener("click", (event) => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || !dialog.showModal) return;
  event.preventDefault();
  if (!dialog.querySelector("img")) {
    const picture = preview.querySelector("picture").cloneNode(true);
    const image = picture.querySelector("img");
    image.className = "land";
    dialog.append(picture);
  }
  dialog.showModal();
  dialog.scrollLeft = (dialog.scrollWidth - dialog.clientWidth) / 2;
});
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});

const copy = document.querySelector("#copy");
const label = copy.querySelector("span");
const original = label.textContent;
copy.hidden = false;
let resetTimer;
copy.addEventListener("click", async () => {
  const code = document.querySelector("pre code");
  try {
    await navigator.clipboard.writeText(code.textContent);
    label.textContent = copy.dataset.done;
  } catch {
    window.getSelection()?.selectAllChildren(code);
    label.textContent = copy.dataset.manual;
  }
  clearTimeout(resetTimer);
  resetTimer = setTimeout(() => {
    label.textContent = original;
  }, 2500);
});
