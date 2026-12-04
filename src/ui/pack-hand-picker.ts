import {openBlindDeckDialog} from './blind-deck-view.js';
import type {BlindDeckHandSelection} from './blind-deck-view.js';

/** Packs record an ordered selection through the full-deck dialog. */
export function openPackHandPicker(selection:BlindDeckHandSelection):void {
 openBlindDeckDialog({selection});
}
