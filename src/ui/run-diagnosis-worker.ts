import {ACTIVE_SHOP_ENGINE,assessRunWithActiveShopPolicy,cachedRunEstimator} from '../advisor/run-diagnosis.js';
import type {RunAssessment,ShopDiagnosisEngine} from '../advisor/run-diagnosis.js';
import type {ShopPlan} from '../advisor/shop-context.js';
import type {GameState} from '../state/model.js';

export interface RunDiagnosisRequest {requestId:number;key:string;state:GameState;objective?:ShopPlan;engine?:ShopDiagnosisEngine}
export interface RunDiagnosisResponse {requestId:number;key:string;result:RunAssessment}

const worker=self as unknown as {
 onmessage:((message:MessageEvent<RunDiagnosisRequest>)=>void)|null;
 postMessage(response:RunDiagnosisResponse):void;
};
const estimate=cachedRunEstimator();

worker.onmessage=({data:{requestId,key,state,objective,engine}})=>worker.postMessage({
 requestId,key,result:assessRunWithActiveShopPolicy(state,estimate,10_000,objective,engine??ACTIVE_SHOP_ENGINE),
});
