import { createController, type Panel } from "../../src/controller.js";

function inspectedOrigin() {
  return new Promise<string>((resolve, reject) => {
    chrome.devtools.inspectedWindow.eval<string>("window.location.origin", (value, error) => {
      if (error || typeof value !== "string") reject(new Error());
      else resolve(value);
    });
  });
}

const controller = createController(inspectedOrigin);
chrome.devtools.network.onNavigated.addListener(controller.navigate);
chrome.permissions.onRemoved.addListener(controller.disconnect);
window.addEventListener("pagehide", controller.disconnect);
chrome.devtools.panels.create("Workhorse", "icons/32.png", "panel.html", (panel) => {
  panel.onShown.addListener((page) => {
    const target = page as Window & { mountWorkhorse?: (api: Panel) => void };
    const mount = () => target.mountWorkhorse?.(controller);
    if (target.mountWorkhorse) mount();
    else target.addEventListener("load", mount, { once: true });
  });
});
