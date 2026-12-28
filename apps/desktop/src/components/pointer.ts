/** Only the initiating pointer can commit. Losing the window cancels the gesture. */
export function trackPointer(
  pointerId: number,
  move: (event: PointerEvent) => void,
  finish?: (event?: PointerEvent) => void,
) {
  function update(event: PointerEvent) {
    if (event.pointerId === pointerId) move(event)
  }
  function end(event?: PointerEvent) {
    if (event && event.pointerId !== pointerId) return
    window.removeEventListener('pointermove', update)
    window.removeEventListener('pointerup', end)
    window.removeEventListener('pointercancel', end)
    window.removeEventListener('blur', cancel)
    finish?.(event?.type === 'pointerup' ? event : undefined)
  }
  function cancel() {
    end()
  }
  window.addEventListener('pointermove', update)
  window.addEventListener('pointerup', end)
  window.addEventListener('pointercancel', end)
  window.addEventListener('blur', cancel)
}
