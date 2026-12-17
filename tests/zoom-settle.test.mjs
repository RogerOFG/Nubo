import {test} from 'node:test';
import assert from 'node:assert/strict';
import {settleIslandZoom} from '../src/island/zoom-settle.ts';
test('startup places the HWND first and corrects a raster scale that changes after the first fit',async()=>{
 const calls=[];let elapsed=0,raster=1.75,zoom=1;
 await settleIslandZoom({reposition:async()=>{calls.push('place')},dpr:()=>raster*zoom,
   wait:async ms=>{elapsed+=ms;if(elapsed>=150)raster=1},
   fit:async()=>{calls.push('fit');const target=1/raster;const changed=zoom!==target;zoom=target;return changed;}});
 assert.equal(calls[0],'place');assert.equal(calls.filter(x=>x==='fit').length,4);
 assert.equal(zoom,1,'startup cannot keep the temporary 1/1.75 zoom on a 100% monitor');
});
test('the settling wait is bounded even when DPR never acknowledges a zoom change',async()=>{
 let waited=0,fits=0;
 await settleIslandZoom({reposition:async()=>{},dpr:()=>1,wait:async ms=>{waited+=ms},fit:async()=>{fits++;return true}});
 assert.equal(fits,4);assert.equal(waited,3200);
});
