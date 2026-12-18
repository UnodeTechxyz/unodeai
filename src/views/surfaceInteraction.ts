type InputListener = (event: { isTrusted: boolean }) => void;
declare const document: {
  addEventListener(type: string, listener: InputListener, capture: boolean): void;
  removeEventListener(type: string, listener: InputListener, capture: boolean): void;
};

/** Serialized into webviews that can appear automatically. Focus and restoration are not input events. */
export function observeSurfaceInteraction(notify: () => void): void {
  const events = ['click', 'keydown', 'contextmenu', 'wheel', 'paste', 'drop'];
  const interacted: InputListener = event => {
    if (!event.isTrusted) return;
    events.forEach(type => document.removeEventListener(type, interacted, true));
    notify();
  };
  events.forEach(type => document.addEventListener(type, interacted, true));
}
