import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {standardDeck} from "../src/catalog/initial.js";
import type {Fact,GameStateV02,JokerInstance} from "../src/state/model.js";
import {assessShopShadow} from "../src/advisor/utility-policy.js";
import {UTILITY_MODEL_V2_1_BT} from "../src/advisor/models/utility-v2.1-bt.js";

const known=<T>(value:T):Fact<T>=>({status:"known",source:"manual",value});
const joker=(catalogId:string):JokerInstance=>({instanceId:catalogId,catalogId,sellValue:known(3),edition:known("base"),stickers:known([]),counters:{}});
const fixture=(JSON.parse(readFileSync(new URL("../../tests/fixtures/pr2a-boss-states.json",import.meta.url),"utf8")).vessel.state) as GameStateV02;
const rerollCost=5;
function shop(ids:string[],offer?:string,ante=6){
 const state=structuredClone(fixture);
 state.phase="shop";
 state.phaseData={origin:known({ante,kind:"small"})};
 const o=state.observed;
 o.money=known(27);
 o.resources.jokerSlots=known(5);
 o.jokers=known(ids.map(joker));
 o.deck=known({cards:standardDeck()});
 o.nextBlind=known({ante,kind:"big",bossId:known("none"),target:known(15000),reward:known(4)});
 o.visibleBoss=known({ante,kind:"boss",bossId:known("the_hook"),target:known(20000),reward:known(5)});
 o.shop=known({shopId:"shop",ignoredOtherOffers:[],cardOffers:offer?[{offerId:"offer",catalogId:offer,kind:"joker",label:offer,price:known(5),edition:known("base"),stickers:known([])}]:[],voucherOffers:[],packOffers:[]});
 o.jokerContext=known({visibleRerollCost:known(rerollCost),rerollCost:known(rerollCost),startingDeckSize:known(52)});
 o.outOfScope=known({vouchers:[],consumables:[],pendingTags:[],otherModifiers:[]});
 return state;
}
const model=UTILITY_MODEL_V2_1_BT;
const run=(s:GameStateV02,shop2B=true)=>assessShopShadow(s,{model,strictObservedCounters:true,shop2B});
const hasSwap=(s:GameStateV02,id:string)=>run(s).ranked.some(x=>x.candidate.soldJokerCatalogId===id&&x.candidate.action.kind==="swap_joker");
const full=["photograph","fibonacci","joker","gros_michel","blue_joker"];

test("SHOP_HYGIENE: late economy swaps and late Seed Money are blocked",()=>{
 for(const [from,to] of [["fibonacci","reserved_parking"],["jolly","to_the_moon"]]){
  const s=shop([from!,"photograph","joker","gros_michel","blue_joker"],to);
  assert.ok(run(s,false).ranked.some(x=>x.candidate.soldJokerCatalogId===from&&x.candidate.action.kind==="swap_joker"));
  assert.equal(hasSwap(s,from!),false);
 }
 const seed=shop(["joker"]);
 if(seed.observed.shop.status!=="known")throw Error("fixture");
 seed.observed.shop.value.voucherOffers=[{offerId:"seed",catalogId:"v_seed_money",price:known(10)}];
 assert.ok(run(seed,false).ranked.some(x=>x.candidate.action.kind==="buy_voucher"));
 assert.ok(!run(seed).ranked.some(x=>x.candidate.action.kind==="buy_voucher"));
});

test("j_stencil: full-board dead swap is blocked",()=>{
 const t=shop(full,"stencil",7);
 assert.equal(hasSwap(t,"photograph"),false);
});

test("ANTISYNERGY: White Stake Madness, Bus/Photograph, Summit/Ramen and unpaired Gift are discounted",()=>{
 const margin=(s:GameStateV02,on:boolean,id:string)=>run(s,on).ranked.find(x=>x.candidate.boughtJokerCatalogId===id)!.marginOverHold;
 for(const [board,buy] of [["joker","madness"],["ride_the_bus","photograph"],["mystic_summit","ramen"],["joker","gift"]]){
  const s=shop([board!],buy);
  assert.ok(margin(s,true,buy!)<margin(s,false,buy!)-1);
 }
 const withSwash=shop(["swashbuckler"],"gift");
 assert.ok(Math.abs(margin(withSwash,true,"gift")-margin(withSwash,false,"gift"))<1);
});

test("shop2B false preserves exact parity",()=>{
 const s=shop(full,"reserved_parking");
 for(const [strictObservedCounters,shopCal2B] of [[false,false],[true,false],[true,true]]){
  const opts={model,strictObservedCounters,shopCal2B};
  assert.deepEqual({...assessShopShadow(s,opts),elapsedMs:0},{...assessShopShadow(s,{...opts,shop2B:false}),elapsedMs:0});
 }
});
