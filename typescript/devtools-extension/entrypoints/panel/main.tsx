import { createRoot } from "react-dom/client";
import type { Panel } from "../../src/controller.js";
import { App } from "./app.js";

const root = createRoot(document.getElementById("root")!);
function theme(name: string) {
  document.documentElement.dataset.theme = name;
}
if (chrome.devtools) {
  theme(chrome.devtools.panels.themeName);
  chrome.devtools.panels.setThemeChangeHandler(theme);
}
Object.assign(window, {
  mountWorkhorse(api: Panel) {
    api.attach((view) => root.render(<App api={api} view={view} />));
  },
});
