"use client";
import { useEffect } from "react";
/** Follow Safari's visual viewport while its software keyboard is open. */
export function MobileViewport() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () =>
      document.documentElement.style.setProperty(
        "--lh-mobile-height",
        `${viewport.height}px`,
      );
    update();
    viewport.addEventListener("resize", update);
    return () => {
      viewport.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--lh-mobile-height");
    };
  }, []);
  return null;
}
