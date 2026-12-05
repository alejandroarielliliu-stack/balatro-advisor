import {resolveDeck} from './decks.js';
import {VOUCHER_CATALOG} from './voucher-catalog.js';
/** L06: persistent effects inspected in Card:apply_to_run, not played-game evidence. */
export const VOUCHER_EFFECTS:Readonly<Record<string,Readonly<Partial<Record<'hands'|'discards'|'handSize'|'jokerSlots',number>>>>>={
 v_grabber:{hands:1},v_nacho_tong:{hands:1},v_wasteful:{discards:1},v_recyclomancy:{discards:1},
 v_paint_brush:{handSize:1},v_palette:{handSize:1},v_blank:{},v_antimatter:{jokerSlots:1},
 v_seed_money:{},v_money_tree:{},v_clearance_sale:{},v_liquidation:{},v_reroll_surplus:{},v_reroll_glut:{},
 v_magic_trick:{},v_illusion:{}
};
export const supportsVoucher=(id:string)=>Object.hasOwn(VOUCHER_EFFECTS,id);
/** These owned vouchers change observed capacities or generation. Their purchases have separate coverage. */
const OBSERVED_VOUCHERS=new Set(['v_crystal_ball','v_telescope','v_tarot_merchant','v_planet_merchant','v_overstock_norm','v_overstock_plus']);
/** Manual annotations may use the full catalogue without enabling their rules. */
export function cataloguedVouchers(ids:readonly string[]){
 return new Set(ids).size===ids.length && ids.every(id=>{const entry=VOUCHER_CATALOG.find(v=>v.id===id);return entry&&entry.requires.every(required=>ids.includes(required));});
}
export function supportedVouchers(ids:readonly string[]){
 return cataloguedVouchers(ids)&&ids.every(supportsVoucher);
}
export function supportedOwnedVouchers(ids:readonly string[]){
 return cataloguedVouchers(ids)&&ids.every(id=>supportsVoucher(id)||OBSERVED_VOUCHERS.has(id));
}
/** Recompute from the deck, never repeatedly add to previously modified resources. */
export function voucherResources(deckId:string,ids:readonly string[],stakeId='white'){
 const d=resolveDeck(deckId,stakeId), result={hands:d.hands,discards:d.discards,handSize:d.handSize,jokerSlots:d.jokerSlots};
 for(const id of new Set(ids))for(const [key,amount] of Object.entries(VOUCHER_EFFECTS[id]??{}))result[key as keyof typeof result]+=amount;
 return result;
}

export function voucherShopSlots(ids:readonly string[]){
 return 2+Number(ids.includes('v_overstock_norm'))+Number(ids.includes('v_overstock_plus'));
}

export function voucherConsumableSlots(deckId:string,ids:readonly string[]){
 const deck=resolveDeck(deckId);
 const startedWithCrystalBall=deck.initialItems.some(item=>item.id==='v_crystal_ball');
 return deck.consumableSlots-Number(startedWithCrystalBall)+Number(ids.includes('v_crystal_ball'));
}
