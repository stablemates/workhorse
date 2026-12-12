import { useSyncExternalStore } from "react";

const start = Date.UTC(2026, 11, 12);
const end = Date.UTC(2027, 0, 6);
const day = 86_400_000;

const comet = {
  light: new URL("./assets/workhorse-comet-on-light.svg", import.meta.url).href,
  dark: new URL("./assets/workhorse-comet-on-dark.svg", import.meta.url).href,
  icon: new URL("./assets/workhorse-comet.png", import.meta.url).href,
};
const northernLights = {
  light: new URL("./assets/workhorse-northern-lights-on-light.svg", import.meta.url).href,
  dark: new URL("./assets/workhorse-northern-lights-on-dark.svg", import.meta.url).href,
  icon: new URL("./assets/workhorse-northern-lights.png", import.meta.url).href,
};

export function winterMarkAt(now: number) {
  if (now < start || now >= end) return null;
  return Math.floor((now - start) / day) % 2 === 0 ? comet : northernLights;
}

export function subscribeWinterMark(notify: () => void, browserDocument: EventTarget = document) {
  if (Date.now() >= end) return () => {};
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    const now = Date.now();
    if (now < end) timer = setTimeout(refresh, day - (now % day));
  }
  function refresh() {
    clearTimeout(timer);
    notify();
    schedule();
  }
  schedule();
  browserDocument.addEventListener("visibilitychange", refresh);
  return () => {
    clearTimeout(timer);
    browserDocument.removeEventListener("visibilitychange", refresh);
  };
}

export function useWinterMark() {
  return useSyncExternalStore(
    subscribeWinterMark,
    () => winterMarkAt(Date.now()),
    () => null,
  );
}
