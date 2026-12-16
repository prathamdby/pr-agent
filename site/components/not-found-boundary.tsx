import { lazy, Suspense } from "react";

const loadNotFound = () => import("@/components/not-found");

const NotFoundView = import.meta.env.SSR
  ? (await loadNotFound()).NotFound
  : lazy(() => loadNotFound().then((mod) => ({ default: mod.NotFound })));

export function DeferredNotFound() {
  return (
    <Suspense fallback={<div className="min-h-svh" aria-hidden="true" />}>
      <NotFoundView />
    </Suspense>
  );
}
