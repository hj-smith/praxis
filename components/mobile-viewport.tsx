"use client";
import { useEffect } from "react";

export const MOBILE_VIEWPORT_QUERY = "(max-width: 639px)";

/** Follow Safari's visual viewport while its software keyboard is open. */
export function MobileViewport() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const mobile = window.matchMedia(MOBILE_VIEWPORT_QUERY);
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!mobile.matches) {
        root.style.removeProperty("--lh-mobile-height");
        root.style.removeProperty("--lh-mobile-top");
        delete root.dataset.mobileKeyboard;
        return;
      }
      // Pinch zoom changes the visible rectangle too. Leave the layout alone
      // so the user can pan around it while zoomed in.
      if (Math.abs(viewport.scale - 1) > 0.01 || viewport.height <= 0) return;
      root.style.setProperty("--lh-mobile-height", `${viewport.height}px`);
      root.style.setProperty("--lh-mobile-top", `${Math.max(0, viewport.offsetTop)}px`);
      root.toggleAttribute("data-mobile-keyboard", window.innerHeight - viewport.height > 120);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      root.style.removeProperty("--lh-mobile-height");
      root.style.removeProperty("--lh-mobile-top");
      delete root.dataset.mobileKeyboard;
    };
  }, []);
  return null;
}
