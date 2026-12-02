import {mountCollectionUi, type MountCollectionUiOptions} from "@mdbase-dev/ui/collections";

/** A view can close while its collection controls are downloading. */
export function mountJournalControls(host: HTMLElement, options: MountCollectionUiOptions, lifetime: AbortSignal): void {
  if (lifetime.aborted) return;
  const controls = mountCollectionUi(host, options);
  lifetime.addEventListener("abort", () => controls.unmount(), {once: true});
}
