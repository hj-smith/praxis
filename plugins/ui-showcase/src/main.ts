import type { PluginFrontendContext, PluginSurfaceTarget } from "learnharness-plugin-api";
import { Scope } from "./dom.ts";
import { mountGallery } from "./gallery.ts";
import { openSurfaceDemo } from "./surfaces.ts";

export function activate(ctx: PluginFrontendContext): () => void {
  const scope = new Scope(ctx.signal);
  if (scope.signal.aborted) return scope.dispose;
  // Targets identify mounted page lifetimes. Retired pages must not be retained.
  const surfaces = new WeakMap<PluginSurfaceTarget, ReturnType<typeof openSurfaceDemo>>();
  scope.own(ctx.registerView({ id: "gallery", name: "UI Showcase", mount: (root, signal) => mountGallery(root, ctx, signal) }));
  scope.own(ctx.registerAction({ id: "open-gallery", name: "UI Showcase", run: () => ctx.app.openView("gallery") }));
  scope.own(ctx.placeAction({ id: "gallery-sidebar", actionId: "open-gallery", location: "sidebar" }));
  scope.own(ctx.registerAction({
    id: "open-surface", name: "UI Showcase surface",
    run(context) {
      if (context.placement !== "top-bar" || context.surface !== "session") {
        throw new Error("UI Showcase surface requires a native session top-bar context.");
      }
      if (scope.signal.aborted) return;
      const target = context.surfaceTarget, existing = surfaces.get(target);
      if (existing) {
        surfaces.delete(target);
        existing.dispose();
        return;
      }
      const handle = openSurfaceDemo(ctx.ui, target, scope.signal, () => {
        if (surfaces.get(target) === handle) surfaces.delete(target);
      });
      // The host owns disposal on target retirement and scope abort; no strong
      // activation-wide handle list is needed for these page-owned surfaces.
      surfaces.set(target, handle);
    },
  }));
  scope.own(ctx.placeAction({ id: "surface-topbar", actionId: "open-surface", location: "top-bar", sessions: ["teaching", "practice"] }));
  return scope.dispose;
}
