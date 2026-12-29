/** Spread on a name that opens something without being a button: a row whose
 *  whole width takes the click also holds a checkbox, a pin, a drag handle,
 *  which no button may contain. Tab stops on the name, a screen reader says it
 *  as a button, and Enter or Space clicks it — the same click, so whatever the
 *  mouse gets, on the name or on its row, the keyboard gets too. */
export const PRESSABLE = {
  role: 'button' as const,
  tabIndex: 0,
  onKeyDown: (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    // The page's own Space (a player's) and arrows are not for it.
    e.stopPropagation();
    if (!e.repeat) (e.currentTarget as HTMLElement).click();
  },
  // A pointer's press leaves no focus behind, or the next Space, meant for the
  // player on the page, would press the name again.
  onMouseUp: (e: MouseEvent) => { (e.currentTarget as HTMLElement).blur(); },
};
